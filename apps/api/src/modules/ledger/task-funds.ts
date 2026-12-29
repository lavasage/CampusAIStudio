import { SEMESTER_BUDGET_DEFAULTS } from '@campus-ai/shared';
import {
  checkWatermark,
  conflict,
  semesterView,
  type LockedMember,
  type LockedSpace,
  type MemberKey,
  type Tx,
} from './locks.js';
import { personalAvailable, sharedAvailable } from './balances.js';

export async function reserveCapacity(
  tx: Tx,
  space: LockedSpace,
  member: LockedMember,
  key: MemberKey,
  inFlight: number,
  points: number,
) {
  if (inFlight >= SEMESTER_BUDGET_DEFAULTS.maxConcurrentTasksPerStudent)
    conflict('CONCURRENCY_LIMIT');
  const amount = BigInt(points);
  const budget = await semesterView(tx, key.tenantId, space.semesterId);
  if (budget.isPausedByAdmin) conflict('ORDERS_PAUSED');
  checkWatermark(budget, amount);
  const pool = sharedAvailable(space);
  const personal = personalAvailable(space, member);
  if (pool < amount) conflict('INSUFFICIENT_SPACE_FUNDS');
  if (personal < amount) conflict('INSUFFICIENT_MEMBER_FUNDS');
  return (personal < pool ? personal : pool) - amount;
}

export function admissionKey(spaceId: string, userId: string, requestKey: string) {
  return JSON.stringify(['FROZEN', spaceId, userId, requestKey]);
}

export async function freezeTask(
  tx: Tx,
  space: LockedSpace,
  key: MemberKey,
  runId: string,
  points: number,
  availableAfterPoints: bigint,
  requestKey: string,
  traceId: string,
) {
  const { tenantId, spaceId, userId } = key;
  if (space.type === 'COURSE')
    await tx.memberWallet.update({
      where: { tenantId_spaceId_userId: key },
      data: { availablePoints: { decrement: points } },
    });
  await tx.spaceMember.update({
    where: { tenantId_spaceId_userId: key },
    data: { taskFrozenPoints: { increment: points } },
  });
  await tx.space.update({
    where: { id: spaceId, tenantId },
    data: { frozenPoints: { increment: points } },
  });
  await tx.userConcurrencyLock.update({
    where: { tenantId_userId: { tenantId, userId } },
    data: { inFlight: { increment: 1 } },
  });
  await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      actorId: userId,
      targetStudent: userId,
      taskId: runId,
      eventType: 'FROZEN',
      deltaPoints: points,
      availableAfterPoints,
      operationKey: admissionKey(spaceId, userId, requestKey),
      reason: 'Workflow accepted',
      traceId,
    },
  });
}

export async function releaseSlot(tx: Tx, key: MemberKey) {
  const slot = await tx.userConcurrencyLock.updateMany({
    where: { tenantId: key.tenantId, userId: key.userId, inFlight: { gt: 0 } },
    data: { inFlight: { decrement: 1 } },
  });
  if (!slot.count) throw new Error('Missing in-flight slot at finalization');
}

export async function recordFeeDecision(
  tx: Tx,
  space: LockedSpace,
  key: MemberKey,
  runId: string,
  nodeRunId: string,
  traceId: string,
  decision: {
    eventType: 'FEE_REVIEW' | 'FEE_APPROVED';
    actorId: string;
    reason: string;
    points: number;
    approver?: string;
  },
) {
  const { eventType, actorId, reason, points, approver } = decision;
  await tx.walletLedgerEntry.create({
    data: {
      tenantId: key.tenantId,
      spaceId: key.spaceId,
      semesterId: space.semesterId,
      targetStudent: key.userId,
      taskId: runId,
      nodeRunId,
      traceId,
      eventType,
      actorId,
      reason,
      approver,
      deltaPoints: points,
      operationKey: JSON.stringify([eventType, nodeRunId]),
    },
  });
}

export async function postTerminal(
  tx: Tx,
  space: LockedSpace,
  key: MemberKey,
  runId: string,
  nodeRunId: string | null,
  held: number,
  charged: number,
  outcome: 'SETTLED' | 'RELEASED',
  traceId: string,
) {
  const { tenantId, spaceId, userId } = key;
  const moved = await tx.spaceMember.updateMany({
    where: { ...key, taskFrozenPoints: { gte: held } },
    data: { taskFrozenPoints: { decrement: held } },
  });
  if (moved.count !== 1 || space.frozenPoints < BigInt(held))
    throw new Error('Task hold does not match the wallet');
  await tx.space.update({
    where: { id: spaceId, tenantId },
    data: { frozenPoints: { decrement: held }, settledPoints: { increment: charged } },
  });
  await tx.memberWallet.update({
    where: { tenantId_spaceId_userId: key },
    data: {
      settledPoints: { increment: charged },
      ...(space.type === 'COURSE' ? { availablePoints: { increment: held - charged } } : {}),
    },
  });
  await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      actorId: 'SYSTEM',
      targetStudent: userId,
      taskId: runId,
      nodeRunId,
      eventType: outcome,
      deltaPoints: outcome === 'SETTLED' ? charged : held,
      reason: outcome === 'SETTLED' ? 'Verified delivery' : 'Confirmed undelivered',
      traceId,
    },
  });
  if (outcome === 'SETTLED' && charged !== held) {
    await tx.walletLedgerEntry.create({
      data: {
        tenantId,
        spaceId,
        semesterId: space.semesterId,
        actorId: 'SYSTEM',
        targetStudent: userId,
        taskId: runId,
        nodeRunId,
        eventType: charged < held ? 'RELEASED' : 'ADDITIONAL_HOLD',
        deltaPoints: Math.abs(held - charged),
        reason: 'Actual charge differs from reserved price',
        traceId,
      },
    });
  }
}
