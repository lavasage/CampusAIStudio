import type { NodeStatus, TaskStatus } from '@prisma/client';
import { sumPoints, type SessionUser, type StorageObjectVerification } from '@campus-ai/shared';
import { randomUUID } from 'node:crypto';
import {
  alert,
  databaseTime,
  isUnsubmitted,
  matchesSource,
  owns,
  transferDeadlineReached,
  wakeNode,
  type Fence,
  type TransferUnit,
} from './execution.js';
import { completeExit } from '../auth-edu/enrollment.js';
import { denied } from '../auth-edu/session.js';
import {
  lockFundingSpace,
  conflict,
  lockMember,
  lockConcurrency,
  lockRunAndNodes,
  type Tx,
} from '../ledger/locks.js';
import { personalAvailable, sharedAvailable } from '../ledger/balances.js';
import { postTerminal, recordFeeDecision, releaseSlot } from '../ledger/task-funds.js';
import { recordSubmission } from '../auth-edu/education.js';
import { requireFeeDelivery, type FeeDelivery } from './fee-delivery.js';

// Internal boundary for the worker and reconciliation. Provider/storage I/O and verification precede this transaction.
// AssetObject records are the durable receipts for verified, readable transfers.
type Evidence = 'VERIFIED_DELIVERY' | 'CONFIRMED_FAILURE' | 'CONFIRMED_CANCEL';
export type FinalizeRequest = {
  tenantId: string;
  runId: string;
  nodeId: string;
  evidence: Evidence;
  traceId: string;
  actualPoints?: number;
  authoritative?: boolean;
  fence?: Fence;
  verified?: StorageObjectVerification[];
  expiredObjects?: StorageObjectVerification[];
  onlyUnsubmitted?: boolean;
  feeApproval?: {
    actor: SessionUser;
    approver: string;
    reason: string;
    delivery: FeeDelivery | null;
  };
};
function parentStatus(nodes: { status: NodeStatus; accountingFinalized: boolean }[]): TaskStatus {
  if (nodes.some((n) => !n.accountingFinalized)) return 'RUNNING';
  if (nodes.every((n) => n.status === 'SUCCEEDED')) return 'SUCCEEDED';
  if (nodes.some((n) => n.status === 'SUCCEEDED')) return 'PARTIAL_SUCCEEDED';
  return nodes.some((n) => n.status === 'FAILED') ? 'FAILED' : 'CANCELLED';
}
export async function lockAccounting(tx: Tx, tenantId: string, runId: string) {
  const scope = await tx.workflowRun.findFirst({
    where: { tenantId, id: runId },
    select: { spaceId: true, studentId: true },
  });
  if (!scope) denied();
  const { spaceId, studentId: userId } = scope;
  const key = { tenantId, spaceId, userId };
  const space = await lockFundingSpace(tx, tenantId, spaceId, true);
  const member = await lockMember(tx, key);
  await lockConcurrency(tx, tenantId, userId);
  const run = await lockRunAndNodes(tx, tenantId, runId);
  return { key, space, member, run };
}

export async function cancelRun(tx: Tx, actor: SessionUser, runId: string, traceId: string) {
  if (actor.role !== 'STUDENT') denied();
  const context = await lockAccounting(tx, actor.tenantId, runId);
  const { run } = context;
  if (actor.userId !== run.studentId) denied();
  const node = run.nodes.find(
    (n) => !n.accountingFinalized && n.status !== 'DELIVERED_PENDING_FINAL',
  );
  if (node && !run.accountingFinalized) {
    if (!run.cancelRequested) {
      await tx.workflowRun.update({ where: { id: runId }, data: { cancelRequested: true } });
      await tx.nodeRun.update({ where: { id: node.id }, data: { cancelRequested: true } });
    }
    if (isUnsubmitted(node))
      await finishLocked(
        tx,
        { tenantId: actor.tenantId, runId, nodeId: node.id, traceId, evidence: 'CONFIRMED_CANCEL' },
        context,
      );
    else if (!run.cancelRequested) await wakeNode(tx, node, traceId);
  }
  return { id: runId };
}
export async function finalizeNode(tx: Tx, request: FinalizeRequest) {
  return finishLocked(tx, request, await lockAccounting(tx, request.tenantId, request.runId));
}
async function finishLocked(
  tx: Tx,
  request: FinalizeRequest,
  context: Awaited<ReturnType<typeof lockAccounting>>,
) {
  const { tenantId, runId, nodeId, traceId, evidence, feeApproval: approval } = request;
  if (
    approval &&
    (approval.actor.role !== 'SCHOOL_ADMIN' ||
      approval.actor.tenantId !== tenantId ||
      evidence !== 'VERIFIED_DELIVERY')
  )
    denied();
  const { key, space, member, run } = context;
  const { spaceId, userId } = key;
  const node = run.nodes.find((n) => n.id === nodeId);
  const skipped = { posted: 0, disposition: 'UNCHANGED' } as const;
  const feePending = { posted: 0, disposition: 'FEE_RECONCILIATION_REQUIRED' } as const;
  const approvalKey = JSON.stringify(['FEE_APPROVED', nodeId]);
  if (approval && (!node || node.settlementSubstatus !== 'FEE_RECONCILIATION_REQUIRED')) {
    const receipt = await tx.walletLedgerEntry.findFirst({
      where: { tenantId, taskId: runId, nodeRunId: nodeId, operationKey: approvalKey },
    });
    if (receipt) return { posted: 0, disposition: 'ALREADY_APPROVED' } as const;
    conflict('NO_PENDING_FEE');
  }
  if (
    run.accountingFinalized ||
    !node ||
    node.accountingFinalized ||
    (node.conflictDetected && !request.authoritative)
  )
    return skipped;
  const adjudicatedFailure =
    request.authoritative && node.conflictDetected && evidence !== 'VERIFIED_DELIVERY';
  if (
    node.settlementSubstatus === 'FEE_RECONCILIATION_REQUIRED' &&
    !approval &&
    !adjudicatedFailure
  )
    return feePending;
  const now = await databaseTime(tx);
  if (request.fence && !owns(node, request.fence, now)) return skipped;
  if (
    request.onlyUnsubmitted &&
    (!isUnsubmitted(node) || (node.status !== 'QUEUED' && evidence !== 'CONFIRMED_CANCEL'))
  )
    return skipped;
  const whole = run.billingUnit === 'WHOLE_ORDER';
  const successful = evidence === 'VERIFIED_DELIVERY';
  const stages = run.nodes;
  const snapshot = run.intentSnapshot as {
    steps?: { stepIndex: number; quantity: number; points: number }[];
  };
  const expected = snapshot.steps?.find((s) => s.stepIndex === node.stepIndex)?.quantity ?? 1;
  const plan = node.transferPlan as unknown as TransferUnit[] | null;
  if (request.verified || request.expiredObjects) {
    const objects = request.verified ?? request.expiredObjects!;
    if (
      !request.fence ||
      node.status !== 'TRANSFERRING' ||
      !plan ||
      plan.length !== expected ||
      objects.length !== expected ||
      !plan.every((u, i) => objects[i]!.key === u.key)
    )
      return skipped;
    const matches = plan.map((u, i) => matchesSource(objects[i]!, u));
    if (request.verified) {
      if (
        !successful ||
        !matches.every(Boolean) ||
        plan[0]!.sha256 !== node.sourceSha256 ||
        BigInt(plan[0]!.byteLength!) !== node.sourceByteLength
      )
        return skipped;
      for (const u of plan) {
        await tx.$executeRaw`INSERT INTO "AssetObject" (id,"tenantId","nodeRunId","objectKey","byteLength",sha256,"contentType")
          VALUES (${randomUUID()},${tenantId},${nodeId},${u.key},${BigInt(u.byteLength!)},${u.sha256!},${u.contentType!})
          ON CONFLICT ("objectKey") DO NOTHING`;
      }
    } else {
      if (
        successful ||
        !request.fence.expiryProbe ||
        !transferDeadlineReached(node, now) ||
        !node.sourceExpiresAt ||
        node.sourceExpiresAt > now ||
        objects.some(
          (o, i) => o.exists && (!o.readable || !plan[i]!.sha256 || !plan[i]!.byteLength),
        ) ||
        matches.every(Boolean)
      )
        return skipped;
      for (const [i, object] of objects.entries()) {
        if (!matches[i] && object.exists) {
          await alert(tx, node, traceId, 'DAMAGED_OBJECT_CLEANUP ' + object.key);
        }
      }
    }
  }
  const assets = await tx.assetObject.findMany({
    where: { tenantId, nodeRunId: nodeId },
    select: { byteLength: true, sha256: true, objectKey: true },
  });
  if (approval) requireFeeDelivery(node, expected, assets, approval.delivery);
  const delivered =
    assets.filter((a) => a.byteLength > 0n && /^[0-9a-f]{64}$/i.test(a.sha256)).length >=
      expected &&
    (!node.plannedObjectKey ||
      assets.some(
        (a) =>
          a.objectKey === node.plannedObjectKey &&
          a.sha256 === node.sourceSha256 &&
          a.byteLength === node.sourceByteLength,
      ));
  if (
    request.verified &&
    !plan!.every((u) =>
      assets.some(
        (a) =>
          a.objectKey === u.key && a.sha256 === u.sha256 && a.byteLength === BigInt(u.byteLength!),
      ),
    )
  )
    throw new Error('Object registration conflicts with the verified delivery');
  async function advance() {
    const next = stages.find(
      (n) =>
        n.stepIndex > node!.stepIndex &&
        !n.accountingFinalized &&
        n.status !== 'DELIVERED_PENDING_FINAL',
    );
    if (!next) return;
    if (run.cancelRequested) {
      await finalizeNode(tx, {
        tenantId,
        runId,
        nodeId: next.id,
        evidence: 'CONFIRMED_CANCEL',
        onlyUnsubmitted: true,
        traceId,
      });
    } else await wakeNode(tx, next, traceId);
  }
  if (successful) {
    if (!delivered || !['TRANSFERRING', 'UNKNOWN_TIMEOUT'].includes(node.status)) return skipped;
    if (
      stages.some(
        (n) =>
          n.stepIndex < node.stepIndex &&
          !['SUCCEEDED', 'DELIVERED_PENDING_FINAL'].includes(n.status),
      )
    )
      return skipped;
    if (whole && node.id !== stages.at(-1)!.id) {
      await tx.nodeRun.update({
        where: { id: nodeId },
        data: {
          status: 'DELIVERED_PENDING_FINAL',
          workerLeaseExpiresAt: null,
          transferLeaseExpiresAt: null,
        },
      });
      await tx.workflowRun.update({ where: { id: runId }, data: { status: 'RUNNING' } });
      await advance();
      return { posted: 0, disposition: 'DELIVERED_PENDING_FINAL' } as const;
    }
  } else {
    if (
      (delivered && !adjudicatedFailure) ||
      !['QUEUED', 'RUNNING', 'RETRY_WAIT', 'TRANSFERRING', 'UNKNOWN_TIMEOUT'].includes(
        node.status,
      ) ||
      (node.transferLeaseExpiresAt && node.transferLeaseExpiresAt > now)
    )
      return skipped;
  }
  const downstream = successful
    ? []
    : stages.filter(
        (n) => n.stepIndex > node.stepIndex && n.status === 'QUEUED' && !n.accountingFinalized,
      );
  const held = whole
    ? run.frozenPoints
    : node.frozenPoints + downstream.reduce((n, s) => n + s.frozenPoints, 0);
  const reviewKey = JSON.stringify(['FEE_REVIEW', nodeId]);
  const claim = approval
    ? await tx.walletLedgerEntry.findUniqueOrThrow({
        where: { tenantId_operationKey: { tenantId, operationKey: reviewKey } },
      })
    : undefined;
  const deliveredCharge =
    whole && node.deliveryPoints !== null
      ? sumPoints(
          stages.map(
            (n) =>
              n.deliveryPoints ?? snapshot.steps!.find((s) => s.stepIndex === n.stepIndex)!.points,
          ),
        )
      : node.deliveryPoints;
  const charged = successful
    ? (claim?.deltaPoints ?? request.actualPoints ?? deliveredCharge ?? held)
    : 0;
  if (!Number.isSafeInteger(charged) || charged < 0 || charged > 2_147_483_647)
    throw new RangeError('Invalid integer charge');
  if (
    charged > held &&
    (BigInt(charged - held) > personalAvailable(space, member) ||
      BigInt(charged - held) > sharedAvailable(space))
  ) {
    if (approval) conflict('INSUFFICIENT_FEE_CREDIT');
    await recordFeeDecision(tx, space, key, runId, nodeId, traceId, {
      eventType: 'FEE_REVIEW',
      actorId: 'SYSTEM',
      reason: 'Actual charge requires additional credit',
      points: charged,
    });
    await tx.nodeRun.update({
      where: { id: nodeId },
      data: { settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED' },
    });
    await tx.workflowRun.update({
      where: { id: runId },
      data: { settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED' },
    });
    return feePending;
  }
  if (approval)
    await recordFeeDecision(tx, space, key, runId, nodeId, traceId, {
      eventType: 'FEE_APPROVED',
      actorId: approval.actor.userId,
      approver: approval.approver,
      reason: approval.reason,
      points: 0,
    });
  const released = successful ? Math.max(0, held - charged) : held;
  const nodeStatus: NodeStatus = successful
    ? 'SUCCEEDED'
    : evidence === 'CONFIRMED_CANCEL'
      ? 'CANCELLED'
      : 'FAILED';
  await tx.nodeRun.update({
    where: { id: nodeId },
    data: {
      status: nodeStatus,
      conflictDetected: false,
      workerLeaseOwner: null,
      workerLeaseExpiresAt: null,
      nextRetryAt: null,
      retryUnsubmitted: false,
      transferLeaseExpiresAt: null,
      accountingFinalized: true,
      frozenPoints: 0,
      settlementSubstatus: 'NORMAL',
      settledPoints: whole ? 0 : charged,
      releasedPoints: whole ? 0 : successful ? released : node.frozenPoints,
    },
  });
  if (whole) {
    await tx.nodeRun.updateMany({
      where: {
        tenantId,
        workflowRunId: runId,
        isActiveAttempt: true,
        status: 'DELIVERED_PENDING_FINAL',
      },
      data: { status: successful ? 'SUCCEEDED' : 'CANCELLED', accountingFinalized: true },
    });
    await tx.nodeRun.updateMany({
      where: { tenantId, workflowRunId: runId, isActiveAttempt: true, accountingFinalized: false },
      data: { status: 'CANCELLED', accountingFinalized: true },
    });
  } else if (downstream.length) {
    // Each dependent owns its own remaining hold. Preserve the released amount on that attempt.
    for (const child of downstream) {
      await tx.nodeRun.update({
        where: { id: child.id },
        data: {
          status: 'CANCELLED',
          accountingFinalized: true,
          releasedPoints: child.frozenPoints,
          frozenPoints: 0,
        },
      });
      await postTerminal(
        tx,
        space,
        key,
        runId,
        child.id,
        child.frozenPoints,
        0,
        'RELEASED',
        traceId,
      );
    }
  }
  await postTerminal(
    tx,
    space,
    key,
    runId,
    nodeId,
    whole ? held : node.frozenPoints,
    charged,
    successful ? 'SETTLED' : 'RELEASED',
    traceId,
  );
  const active = await tx.nodeRun.findMany({
    where: { tenantId, workflowRunId: runId, isActiveAttempt: true },
    select: { status: true, accountingFinalized: true, settlementSubstatus: true },
  });
  const status = parentStatus(active);
  const finished = status !== 'RUNNING';
  const anyDelivered = active.some((n) => n.status === 'SUCCEEDED');
  await tx.workflowRun.update({
    where: { id: runId },
    data: {
      status,
      accountingFinalized: finished,
      settlementSubstatus: active.some(
        (n) => !n.accountingFinalized && n.settlementSubstatus === 'FEE_RECONCILIATION_REQUIRED',
      )
        ? 'FEE_RECONCILIATION_REQUIRED'
        : 'NORMAL',
      frozenPoints: { decrement: held },
      settledPoints: { increment: charged },
      releasedPoints: { increment: released },
    },
  });
  await tx.reconciliationAlert.updateMany({
    where: {
      nodeRunId: node.id,
      resolvedAt: null,
      OR: [
        {
          reason: {
            in: [
              'CONFLICTING_PROVIDER_EVIDENCE',
              'UNCONFIRMED_PROVIDER_ACCEPTANCE',
              'PROVIDER_OUTCOME_UNKNOWN',
              'INCOMPLETE_PROVIDER_DELIVERY',
              'PROVIDER_DEADLINE_EXCEEDED',
              'STORAGE_CAPACITY',
              'DELIVERY_STORAGE_UNREACHABLE',
              'TRANSFER_SIZE_LIMIT',
              'DISPUTED_PROVIDER_CHARGE',
            ],
          },
        },
        { reason: { startsWith: 'DEAD_LETTER_VERIFY_UPSTREAM ' } },
      ],
    },
    data: { resolvedAt: now },
  });
  if (!finished && successful) await advance();
  if (finished) {
    await releaseSlot(tx, key);
    if (
      anyDelivered &&
      !(
        await tx.assignment.findUniqueOrThrow({
          where: { tenantId, spaceId, id: run.assignmentId },
          select: { manualSubmission: true },
        })
      ).manualSubmission
    )
      await recordSubmission(tx, {
        tenantId,
        spaceId,
        assignmentId: run.assignmentId,
        studentId: userId,
        workflowRunId: runId,
      });
    if (member.status === 'PENDING_EXIT')
      await completeExit(tx, space, tenantId, userId, 'SYSTEM', traceId);
  }
  return { posted: 1, disposition: successful ? 'SETTLED' : 'RELEASED' } as const;
}
