import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { AiPollResult, StorageAdapter, StorageObjectVerification } from '@campus-ai/shared';
import { assertSafeIntegerPoints } from '@campus-ai/shared';
import {
  arkOrigins,
  allowedArkArtifact,
  beginTransfer,
  claimRepair,
  deferWork,
  finalizeNode,
  matchesSource,
  pinSource,
  renewTransfer,
  withWork,
  WORKER_LEASE_MS,
  type TransferUnit,
  type Work,
} from '@campus-ai/api/worker';

export async function planDelivery(db: PrismaClient, work: Work, result: AiPollResult) {
  const outputs =
    result.deliveredUnits ?? result.artifactUrls?.map((artifactUrl) => ({ artifactUrl }));
  if (
    outputs?.length !== work.quantity ||
    result.failedUnits?.length ||
    (result.deliveredUnits &&
      (new Set(result.deliveredUnits.map((u) => u.unitId)).size !== work.quantity ||
        result.deliveredUnits.some(
          (u) => !u.unitId || !Number.isSafeInteger(u.actualPoints) || u.actualPoints < 0,
        ))) ||
    (result.actualPoints !== undefined &&
      (!Number.isSafeInteger(result.actualPoints) ||
        result.actualPoints < 0 ||
        result.actualPoints > 2_147_483_647))
  )
    return null;
  const keyPrefix = [work.node.tenantId, work.run.id, work.node.id, 'r' + work.node.logicalAttempt]
    .map(encodeURIComponent)
    .join('/');
  const units: TransferUnit[] = outputs.map((output, i) => ({
    key: (i === 0 ? work.node.plannedObjectKey : null) ?? keyPrefix + '/output-' + (i + 1),
    source: output.artifactUrl
      ? { artifactUrl: output.artifactUrl }
      : 'text' in output && output.text !== undefined
        ? { text: output.text }
        : 'embedding' in output && output.embedding
          ? { embedding: output.embedding }
          : {},
  }));
  if (units.some((u) => !Object.keys(u.source).length)) return null;
  const points = assertSafeIntegerPoints(
    result.actualPoints ?? work.request.unitPricePoints! * work.quantity,
  );
  const expiry = result.sourceExpiresAt ? Date.parse(result.sourceExpiresAt) : NaN;
  return beginTransfer(
    db,
    work,
    units,
    points,
    Number.isFinite(expiry) ? new Date(expiry) : undefined,
  );
}
export type TransferLimits = {
  checkDelivery?: (nodeId?: string) => Promise<boolean>;
  storageMaxBytes?: number;
  sourceMaxBytes: number;
  artifactHosts?: ReadonlySet<string>;
};
export function transferLimits(env: NodeJS.ProcessEnv): TransferLimits {
  function maximum(key: string) {
    if (env[key] === undefined) return;
    const n = Number(env[key]);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid ' + key);
    return n;
  }
  return {
    artifactHosts: env.AI_GATEWAY_PROVIDER === 'volcengine-ark' ? arkOrigins(env).hosts : undefined,
    storageMaxBytes: maximum('CAS_STORAGE_MAX_BYTES'),
    sourceMaxBytes: maximum('CAS_TRANSFER_MAX_BYTES') ?? 128 * 1024 * 1024,
  };
}
class SourceGone extends Error {}
class SourceTooLarge extends Error {}
async function sourceBytes(unit: TransferUnit, signal: AbortSignal, maxBytes: number) {
  const source = unit.source;
  if (source.artifactUrl) {
    const url = new URL(source.artifactUrl);
    if (!['https:', 'data:'].includes(url.protocol)) throw new Error('Unsupported artifact source');
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    const declared = Number(response.headers.get('content-length'));
    if (!response.ok || !response.body || declared > maxBytes) {
      await response.body?.cancel();
      if (response.status === 404 || response.status === 410) throw new SourceGone();
      if (declared > maxBytes) throw new SourceTooLarge();
      throw new Error('Artifact source unavailable');
    }
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > maxBytes) throw new SourceTooLarge();
        parts.push(value);
      }
    } finally {
      await reader.cancel();
    }
    if (declared && !response.headers.get('content-encoding') && declared !== length)
      throw new Error('Incomplete source');
    return {
      bytes: Buffer.concat(parts, length),
      contentType: response.headers.get('content-type') ?? 'application/octet-stream',
    };
  }
  if (source.text !== undefined)
    return { bytes: Buffer.from(source.text), contentType: 'text/plain' };
  if (!source.embedding) throw new Error('Missing artifact source');
  return { bytes: Buffer.from(JSON.stringify(source.embedding)), contentType: 'application/json' };
}
export async function transfer(
  db: PrismaClient,
  storage: StorageAdapter,
  work: Work,
  retryMs: number,
  limits: TransferLimits = transferLimits(process.env),
): Promise<void> {
  const controller = new AbortController();
  // Stop an in-flight PUT before another process can acquire our expired transfer lease.
  const deadline = setTimeout(() => controller.abort(), WORKER_LEASE_MS - 5_000);
  let renewal: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (!renewal)
      renewal = renewTransfer(db, work)
        .then((live) => {
          if (live) deadline.refresh();
          else controller.abort();
        })
        .catch(() => controller.abort())
        .finally(() => {
          renewal = undefined;
        });
  }, WORKER_LEASE_MS / 3);
  let repair: Work | null | void;
  try {
    repair = await verifyDelivery(db, storage, work, retryMs, controller.signal, limits);
  } finally {
    clearInterval(heartbeat);
    await renewal;
    clearTimeout(deadline);
  }
  if (repair) await transfer(db, storage, repair, retryMs, limits);
}
async function verifyDelivery(
  db: PrismaClient,
  storage: StorageAdapter,
  work: Work,
  retryMs: number,
  signal: AbortSignal,
  limits: TransferLimits,
) {
  const plan = work.node.transferPlan as unknown as TransferUnit[] | null;
  if (!plan || plan.length !== work.quantity) {
    await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'MISSING_TRANSFER_MANIFEST');
    return;
  }
  const objects: StorageObjectVerification[] = [];
  // A storage exception is inconclusive, including during the final expiry probe.
  try {
    for (const [i, unit] of plan.entries()) {
      let object = await storage.verifyObject(unit.key);
      if (object.exists && !object.readable) {
        await deferWork(db, work, 'TRANSFERRING', retryMs);
        return;
      }
      if (!matchesSource(object, unit) && !work.fence.expiryProbe) {
        // Re-validate persisted URLs after restart and domain rotation, even for old manifests.
        if (
          limits.artifactHosts &&
          (!unit.source.artifactUrl ||
            !allowedArkArtifact(limits.artifactHosts, unit.source.artifactUrl))
        ) {
          // A missing host approval is reversible. Retain the existing manifest for patrol.
          await deferWork(db, work, 'TRANSFERRING', null, 'DISPUTED_PROVIDER_CHARGE');
          return;
        }
        const { bytes, contentType } = await sourceBytes(unit, signal, limits.sourceMaxBytes);
        if (bytes.length > limits.sourceMaxBytes) throw new SourceTooLarge();
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const pinned =
          bytes.length &&
          (await pinSource(
            db,
            work,
            i,
            sha256,
            bytes.byteLength,
            contentType,
            limits.storageMaxBytes,
          ));
        if (pinned === 'STORAGE_CAPACITY') {
          await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, pinned);
          return;
        }
        if (!pinned) {
          await deferWork(db, work, 'TRANSFERRING', retryMs);
          return;
        }
        Object.assign(unit, { sha256, byteLength: bytes.byteLength, contentType });
        await storage.upload({
          key: unit.key,
          body: bytes,
          contentType,
          signal,
          metadata: {
            'x-source-sha256': sha256,
            'x-source-bytes': String(bytes.byteLength),
            'x-trace-id': work.run.traceId,
          },
        });
        object = await storage.verifyObject(unit.key);
      }
      objects.push(object);
    }
  } catch (error) {
    if (error instanceof SourceTooLarge) {
      await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'TRANSFER_SIZE_LIMIT');
      return;
    }
    if (error instanceof SourceGone)
      await withWork(db, work, (tx, node, now) =>
        tx.nodeRun.update({ where: { id: node.id }, data: { sourceExpiresAt: now } }),
      );
    await deferWork(db, work, 'TRANSFERRING', retryMs);
    return;
  }
  const verified = objects.every((object, i) => matchesSource(object, plan[i]!));
  if (verified && limits.checkDelivery && !(await limits.checkDelivery(work.node.id))) {
    // Preserve the transfer manifest and the freeze. Recovery must not
    // submit the provider job again or infer a refund from a missing read.
    await deferWork(
      db,
      work,
      'TRANSFERRING',
      Math.max(retryMs, 5000),
      'DELIVERY_STORAGE_UNREACHABLE',
    );
    return;
  }
  if (!verified && work.fence.expiryProbe) {
    // Both missing and corrupt copies can be repaired while the source is available.
    const repair = await claimRepair(db, work);
    if (repair) return repair;
    // An expired signed URL is not evidence that Ark refunded a completed job.
    if (limits.artifactHosts) {
      await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'DISPUTED_PROVIDER_CHARGE');
      return;
    }
  }
  if (!verified && !work.fence.expiryProbe) {
    await deferWork(db, work, 'TRANSFERRING', retryMs);
    return;
  }
  await db.$transaction((tx) =>
    finalizeNode(tx, {
      tenantId: work.node.tenantId,
      nodeId: work.node.id,
      runId: work.run.id,
      traceId: work.run.traceId,
      evidence: verified ? 'VERIFIED_DELIVERY' : 'CONFIRMED_FAILURE',
      authoritative: true,
      fence: work.fence,
      ...(verified ? { verified: objects } : { expiredObjects: objects }),
    }),
  );
}
