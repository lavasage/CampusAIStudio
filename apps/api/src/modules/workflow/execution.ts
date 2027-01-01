import { referenceImage, readImage } from './reference.js';
import { gatewayParams } from '../../adapters/ai-gateway/capabilities.js';
import type { NodeRun, PrismaClient } from '@prisma/client';
import {
  MODEL_CATALOG,
  type AiSubmitRequest,
  type StorageAdapter,
  type StorageObjectVerification,
} from '@campus-ai/shared';
import { lockRunAndNodes, type Tx } from '../ledger/locks.js';

export { arkOrigins, allowedArkArtifact } from '../../adapters/ai-gateway/origins.js';
export const WORKER_LEASE_MS = 60_000;
export const SOURCE_LIFETIME_MS = 24 * 60 * 60 * 1000;
export type LockedRun = Awaited<ReturnType<typeof lockRunAndNodes>>;
export type Fence = {
  epoch: number;
  evidenceVersion: number;
  transferEpoch?: number;
  expiryProbe?: boolean;
};
export type TransferUnit = {
  key: string;
  source: { artifactUrl?: string; text?: string; embedding?: number[] };
  sha256?: string;
  byteLength?: number;
  contentType?: string;
};
export function matchesSource(
  object: StorageObjectVerification,
  source: { key: string; sha256?: string | null; byteLength?: number | bigint | null },
) {
  return (
    object.key === source.key &&
    object.exists &&
    object.readable &&
    Number.isSafeInteger(object.byteLength) &&
    object.byteLength > 0 &&
    object.byteLength === Number(source.byteLength) &&
    /^[a-f0-9]{64}$/i.test(object.sha256) &&
    object.sha256 === source.sha256
  );
}
export type Work = {
  node: NodeRun;
  run: LockedRun;
  request: AiSubmitRequest;
  referenceAssetId?: string;
  quantity: number;
  fence: Fence;
  action: 'submit' | 'recover' | 'poll' | 'transfer' | 'cancel';
};
export function isUnsubmitted(node: NodeRun) {
  return (
    node.upstreamTaskId === null &&
    !node.conflictDetected &&
    ((node.status === 'QUEUED' && !node.logicalAttempt && !node.clientRequestKey) ||
      (node.status === 'RETRY_WAIT' && node.retryUnsubmitted))
  );
}
export async function databaseTime(tx: Tx) {
  const [row] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT timezone('UTC', clock_timestamp()) AS now`;
  return row!.now;
}
export async function wakeNode(tx: Tx, node: NodeRun, traceId: string, availableAt?: Date) {
  await tx.transactionalOutbox.create({
    data: {
      tenantId: node.tenantId,
      aggregateId: node.id,
      aggregateType: 'NodeRun',
      eventType: 'NODE_READY',
      payloadJson: { nodeId: node.id },
      traceId,
      availableAt,
    },
  });
}
export async function alert(tx: Tx, node: NodeRun, traceId: string, reason: string) {
  const where = { tenantId: node.tenantId, nodeRunId: node.id, reason, resolvedAt: null };
  if (!(await tx.reconciliationAlert.findFirst({ where, select: { id: true } })))
    await tx.reconciliationAlert.create({ data: { ...where, traceId } });
}
export function owns(node: NodeRun, fence: Fence, now: Date) {
  return (
    node.isActiveAttempt &&
    !node.accountingFinalized &&
    node.leaseEpoch === fence.epoch &&
    node.evidenceVersion === fence.evidenceVersion &&
    !!node.workerLeaseExpiresAt &&
    node.workerLeaseExpiresAt > now &&
    (fence.transferEpoch === undefined ||
      (node.transferLeaseEpoch === fence.transferEpoch &&
        (fence.expiryProbe
          ? !node.transferLeaseExpiresAt || node.transferLeaseExpiresAt <= now
          : !!node.transferLeaseExpiresAt && node.transferLeaseExpiresAt > now)))
  );
}
export function transferDeadlineReached(node: NodeRun, now: Date) {
  return (
    !!node.transferStartedAt &&
    now.getTime() - node.transferStartedAt.getTime() >= SOURCE_LIFETIME_MS
  );
}

export async function claimNode(
  db: PrismaClient,
  tenantId: string,
  nodeId: string,
  owner: string,
  providerAccount: string,
): Promise<Work | null> {
  return db.$transaction(async (tx) => {
    const scope = await tx.nodeRun.findUnique({
      where: { tenantId_id: { tenantId, id: nodeId } },
      select: { workflowRunId: true },
    });
    if (!scope) return null;
    const run = await lockRunAndNodes(tx, tenantId, scope.workflowRunId);
    const node = run.nodes.find((n) => n.id === nodeId);
    const now = await databaseTime(tx);
    const cancelBeforeSubmit = node?.cancelRequested && isUnsubmitted(node);
    if (
      !node ||
      run.accountingFinalized ||
      node.accountingFinalized ||
      (node.settlementSubstatus !== 'NORMAL' && !node.conflictDetected) ||
      node.status === 'DELIVERED_PENDING_FINAL' ||
      (node.providerAccount && node.providerAccount !== providerAccount) ||
      (node.workerLeaseExpiresAt && node.workerLeaseExpiresAt > now) ||
      (node.transferLeaseExpiresAt && node.transferLeaseExpiresAt > now) ||
      (node.status === 'RETRY_WAIT' &&
        node.nextRetryAt &&
        node.nextRetryAt > now &&
        !cancelBeforeSubmit) ||
      run.nodes.some(
        (n) =>
          n.stepIndex < node.stepIndex &&
          !['SUCCEEDED', 'DELIVERED_PENDING_FINAL'].includes(n.status),
      )
    )
      return null;
    const snapshot = run.intentSnapshot as {
      prompt: string;
      steps: {
        stepIndex: number;
        unitPoints: number;
        quantity: number;
        resolution?: string;
        durationSeconds?: number;
        referenceAssetId?: string;
      }[];
    };
    const step = snapshot.steps.find((s) => s.stepIndex === node.stepIndex);
    const model = MODEL_CATALOG.find((m) => m.id === node.modelId);
    if (!model || !step) throw new Error('Missing admitted step or price');
    const fresh = node.status === 'QUEUED' && !node.clientRequestKey;
    const existingDelivery = node.status === 'TRANSFERRING' || !!node.upstreamTaskId;
    const attempt = fresh
      ? node.logicalAttempt + 1
      : Math.max(node.logicalAttempt, existingDelivery ? 1 : 0);
    const clientRequestKey =
      node.clientRequestKey ?? (fresh || existingDelivery ? node.id + ':r' + attempt : null);
    if (!clientRequestKey || !attempt) {
      await tx.nodeRun.update({ where: { id: node.id }, data: { status: 'UNKNOWN_TIMEOUT' } });
      await tx.workflowRun.update({ where: { id: run.id }, data: { status: 'UNKNOWN_TIMEOUT' } });
      await alert(tx, node, run.traceId, 'MISSING_PROVIDER_IDENTITY');
      return null;
    }
    const action = cancelBeforeSubmit
      ? 'cancel'
      : node.status === 'TRANSFERRING'
        ? 'transfer'
        : node.upstreamTaskId
          ? 'poll'
          : (fresh || node.retryUnsubmitted) && !node.cancelRequested
            ? 'submit'
            : 'recover';
    const until = new Date(now.getTime() + WORKER_LEASE_MS);
    // Older single-output transfers already recorded the key and digest directly on the node.
    const legacyPlan =
      (action === 'transfer' || action === 'poll') &&
      !node.transferPlan &&
      step.quantity === 1 &&
      node.plannedObjectKey &&
      node.sourceSha256 &&
      node.sourceByteLength &&
      node.sourceByteLength > 0n
        ? [
            {
              key: node.plannedObjectKey,
              source: {},
              sha256: node.sourceSha256,
              byteLength: Number(node.sourceByteLength),
              contentType: 'application/octet-stream',
            },
          ]
        : null;
    const started =
      node.transferStartedAt ??
      (legacyPlan && node.sourceExpiresAt
        ? new Date(node.sourceExpiresAt.getTime() - SOURCE_LIFETIME_MS)
        : run.enqueuedAt);
    const expiryProbe =
      action === 'transfer' &&
      transferDeadlineReached({ ...node, transferStartedAt: started }, now);
    const status =
      action === 'transfer'
        ? 'TRANSFERRING'
        : node.conflictDetected || node.status === 'UNKNOWN_TIMEOUT'
          ? 'UNKNOWN_TIMEOUT'
          : 'RUNNING';
    if (!cancelBeforeSubmit)
      await tx.workflowRun.update({ where: { id: run.id }, data: { status } });
    const claimed = await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        ...(cancelBeforeSubmit
          ? {}
          : { status, logicalAttempt: attempt, clientRequestKey, retryUnsubmitted: false }),
        providerAccount,
        leaseEpoch: { increment: 1 },
        workerLeaseOwner: owner,
        workerLeaseExpiresAt: until,
        nextRetryAt: null,
        ...(legacyPlan && { transferPlan: legacyPlan, transferStartedAt: started }),
        ...(action === 'transfer' &&
          !expiryProbe && { transferLeaseEpoch: { increment: 1 }, transferLeaseExpiresAt: until }),
      },
    });
    const fence: Fence = {
      epoch: claimed.leaseEpoch,
      evidenceVersion: claimed.evidenceVersion,
      ...(action === 'transfer' && { transferEpoch: claimed.transferLeaseEpoch, expiryProbe }),
    };
    const request: AiSubmitRequest = {
      idempotencyKey: clientRequestKey,
      taskId: node.id,
      tenantId,
      spaceId: run.spaceId,
      modelId: node.modelId,
      category: model.category,
      prompt: snapshot.prompt,
      unitPricePoints: step.unitPoints,
      quantity: step.quantity,
      params: gatewayParams(model.category, {
        resolution: step.resolution,
        durationSeconds: step.durationSeconds,
      }),
      traceId: run.traceId,
    };
    return {
      node: claimed,
      run,
      request,
      referenceAssetId: step.referenceAssetId,
      quantity: step.quantity,
      fence,
      action,
    };
  });
}

// Always acquire the parent before its nodes, including non-financial writes racing finalization.
export async function withWork<T>(
  db: PrismaClient,
  work: Work,
  change: (tx: Tx, node: NodeRun, now: Date) => Promise<T>,
) {
  return db.$transaction(async (tx) => {
    const run = await lockRunAndNodes(tx, work.node.tenantId, work.run.id);
    const node = run.nodes.find((n) => n.id === work.node.id);
    const now = await databaseTime(tx);
    if (!node || run.accountingFinalized || !owns(node, work.fence, now)) return null;
    return change(tx, node, now);
  });
}
// Materialize only immediately before a new submission. Recovery polls need
// neither a second asset read nor an original copy in the persistent task.
export async function prepareSubmission(db: PrismaClient, storage: StorageAdapter, work: Work) {
  const { request, referenceAssetId } = work;
  if (referenceAssetId === undefined) return request;
  if (request.category !== 'img' && request.category !== 'vid') return null;
  const source = await referenceImage(db, work.run, referenceAssetId);
  if (!source) return null;
  let image: string | null;
  try {
    image = await readImage(storage, source);
  } catch {
    // No provider I/O has occurred. Do not leak storage paths or raw errors.
    return null;
  }
  if (!image) return null;
  const stillAllowed = await withWork(db, work, async (tx, node) => {
    if (node.cancelRequested || node.upstreamTaskId) return false;
    const current = await referenceImage(tx, work.run, referenceAssetId);
    return (
      current &&
      current.key === source.key &&
      current.hash === source.hash &&
      current.type === source.type &&
      current.length === source.length
    );
  });
  return stillAllowed ? { ...request, params: { ...request.params, image } } : null;
}

export async function deferWork(
  db: PrismaClient,
  work: Work,
  status: 'RUNNING' | 'RETRY_WAIT' | 'UNKNOWN_TIMEOUT' | 'TRANSFERRING',
  delayMs: number | null,
  reason?: string,
  retryUnsubmitted = false,
) {
  return withWork(db, work, async (tx, node, now) => {
    const at =
      delayMs === null
        ? null
        : new Date(now.getTime() + (retryUnsubmitted && node.cancelRequested ? 0 : delayMs));
    // Opposite callbacks remain visible throughout non-terminal polls and transient errors.
    if (node.conflictDetected) status = 'UNKNOWN_TIMEOUT';
    await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        status,
        nextRetryAt: at,
        workerLeaseOwner: null,
        workerLeaseExpiresAt: null,
        transferLeaseExpiresAt: null,
        retryUnsubmitted,
      },
    });
    await tx.workflowRun.update({
      where: { id: work.run.id },
      data: { status: status === 'RETRY_WAIT' ? 'RUNNING' : status },
    });
    if (reason) await alert(tx, node, work.run.traceId, reason);
    if (at) await wakeNode(tx, node, work.run.traceId, at);
    return true;
  });
}
export async function saveUpstream(db: PrismaClient, work: Work, id: string) {
  return withWork(db, work, async (tx, node) => {
    if (node.upstreamTaskId && node.upstreamTaskId !== id)
      throw new Error('Conflicting upstream identity');
    await tx.nodeRun.update({ where: { id: node.id }, data: { upstreamTaskId: id } });
    return true;
  });
}

export async function beginTransfer(
  db: PrismaClient,
  work: Work,
  units: TransferUnit[],
  points: number,
  sourceExpiresAt?: Date,
) {
  return withWork(db, work, async (tx, node, now) => {
    const plan = (node.transferPlan as unknown as TransferUnit[] | null) ?? units;
    if (plan.length !== units.length) return null;
    let sourceUrlChanged = false;
    for (const [i, unit] of plan.entries()) {
      const incoming = units[i]!;
      if (unit.key !== incoming.key) return null;
      const url = incoming.source.artifactUrl;
      if (url && url !== unit.source.artifactUrl) {
        // Expiry belongs to the previous URL. Keep the object key and source fingerprint pinned.
        unit.source = { artifactUrl: url };
        sourceUrlChanged = true;
      }
    }
    const until = new Date(now.getTime() + WORKER_LEASE_MS);
    const updated = await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        status: 'TRANSFERRING',
        conflictDetected: false,
        deliveryPoints: points,
        plannedObjectKey: node.plannedObjectKey ?? plan[0]!.key,
        transferPlan: plan,
        transferStartedAt: node.transferStartedAt ?? now,
        sourceExpiresAt: sourceExpiresAt ?? (sourceUrlChanged ? null : node.sourceExpiresAt),
        workerLeaseExpiresAt: until,
        transferLeaseEpoch: { increment: 1 },
        transferLeaseExpiresAt: until,
      },
    });
    await tx.workflowRun.update({ where: { id: work.run.id }, data: { status: 'TRANSFERRING' } });
    return {
      ...work,
      node: updated,
      fence: { ...work.fence, transferEpoch: updated.transferLeaseEpoch },
    };
  });
}
// A pinned manifest reserves space before PUT. Even failed transfers may have written
// their object. Count retained reservations until an operator reconciles them, never
// double count a finalized AssetObject or charge again for the same retry.
async function fitsStorageBudget(
  tx: Tx,
  tenantId: string,
  key: string,
  bytes: number,
  capacity: number,
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1842, hashtext(${tenantId}))`;
  const [row] = await tx.$queryRaw<{ used: bigint }[]>`
    WITH objects AS (
      SELECT "objectKey" AS key, "byteLength" AS bytes FROM "AssetObject"
      WHERE "tenantId"=${tenantId}
      UNION ALL
      SELECT part->>'key', (part->>'byteLength')::bigint
      FROM "NodeRun" n CROSS JOIN LATERAL jsonb_array_elements(n."transferPlan") part
      WHERE n."tenantId"=${tenantId} AND part ? 'byteLength'
    )
    SELECT COALESCE(SUM(bytes),0)::bigint AS used FROM (
      SELECT key, MAX(bytes) AS bytes FROM objects WHERE key <> ${key} GROUP BY key
    ) retained`;
  return row!.used + BigInt(bytes) <= BigInt(capacity);
}

export async function pinSource(
  db: PrismaClient,
  work: Work,
  index: number,
  sha256: string,
  byteLength: number,
  contentType: string,
  storageMaxBytes?: number,
) {
  return withWork(db, work, async (tx, node, now) => {
    const plan = node.transferPlan as unknown as TransferUnit[];
    const unit = plan[index]!;
    if (unit.sha256 && (unit.sha256 !== sha256 || unit.byteLength !== byteLength)) return false;
    if (
      storageMaxBytes !== undefined &&
      !(await fitsStorageBudget(tx, node.tenantId, unit.key, byteLength, storageMaxBytes))
    )
      return 'STORAGE_CAPACITY' as const;
    Object.assign(unit, { sha256, byteLength, contentType });
    const until = new Date(now.getTime() + WORKER_LEASE_MS);
    await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        transferPlan: plan,
        workerLeaseExpiresAt: until,
        transferLeaseExpiresAt: until,
        ...(index === 0 && { sourceSha256: sha256, sourceByteLength: byteLength }),
      },
    });
    return true;
  });
}
export async function renewTransfer(db: PrismaClient, work: Work) {
  return withWork(db, work, async (tx, node, now) => {
    const until = new Date(now.getTime() + WORKER_LEASE_MS);
    await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        workerLeaseExpiresAt: until,
        ...(!work.fence.expiryProbe && { transferLeaseExpiresAt: until }),
      },
    });
    return true;
  });
}
export async function claimRepair(db: PrismaClient, probe: Work) {
  return withWork(db, probe, async (tx, node, now) => {
    if (!probe.fence.expiryProbe || (node.sourceExpiresAt && node.sourceExpiresAt <= now))
      return null;
    const until = new Date(now.getTime() + WORKER_LEASE_MS);
    const updated = await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        workerLeaseExpiresAt: until,
        transferLeaseEpoch: { increment: 1 },
        transferLeaseExpiresAt: until,
      },
    });
    return {
      ...probe,
      node: updated,
      fence: { ...probe.fence, transferEpoch: updated.transferLeaseEpoch, expiryProbe: false },
    };
  });
}
