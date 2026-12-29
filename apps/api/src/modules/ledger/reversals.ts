import type { SessionUser, MemberChange } from '@campus-ai/shared';
import { denied } from '../auth-edu/session.js';
import {
  conflict,
  lockFundingSpace,
  lockMember,
  lockConcurrency,
  lockRunAndNodes,
  type Tx,
} from './locks.js';
import { moveMemberFunds } from './member-funds.js';
import { sharedAvailable, requirePoints } from './balances.js';

export async function reverseEntry(
  tx: Tx,
  actor: SessionUser,
  entryId: bigint,
  input: { operationKey: string; points: number; reason: string },
  traceId: string,
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  requirePoints(input.points);
  const { tenantId } = actor;
  const original = await tx.walletLedgerEntry.findFirst({ where: { tenantId, id: entryId } });
  if (!original?.spaceId) denied();
  const spaceId = original.spaceId;
  const space = await lockFundingSpace(tx, tenantId, spaceId, true);
  const key = { tenantId, spaceId, userId: original.targetStudent ?? '' };
  const member = original.targetStudent ? await lockMember(tx, key) : undefined;
  let run;
  if (original.taskId && member) {
    await lockConcurrency(tx, tenantId, key.userId);
    const own = await tx.workflowRun.findFirst({
      where: { id: original.taskId, tenantId, spaceId, studentId: key.userId },
      select: { id: true },
    });
    if (!own) conflict('ORIGINAL_RUN_MISSING');
    run = await lockRunAndNodes(tx, tenantId, own.id);
  }
  const operationKey = JSON.stringify(['REVERSAL', input.operationKey]);
  // A key is tenant-wide, even when competing original entries belong to different semesters.
  const claim = await tx.ledgerReversal.createMany({
    data: {
      tenantId,
      originalEntryId: entryId,
      operationKey: input.operationKey,
      points: input.points,
      traceId,
    },
    skipDuplicates: true,
  });
  if (!claim.count) {
    const old = await tx.walletLedgerEntry.findUnique({
      where: { tenantId_operationKey: { tenantId, operationKey } },
    });
    if (
      !old ||
      old.reversalOfEntryId !== entryId ||
      Math.abs(old.deltaPoints) !== input.points ||
      old.reason !== input.reason
    )
      conflict('IDEMPOTENCY_CONFLICT');
    return { id: old.id.toString() };
  }
  const applied = await tx.ledgerReversal.aggregate({
    where: { tenantId, originalEntryId: entryId },
    _sum: { points: true },
  });
  if ((applied._sum.points ?? 0) > Math.abs(original.deltaPoints))
    conflict('REVERSAL_EXCEEDS_ORIGINAL');
  const n = input.points;
  const event = original.eventType;
  if (event === 'SETTLED' && member && run) {
    if (
      space.settledPoints < BigInt(n) ||
      (member.wallet?.settledPoints ?? 0n) < BigInt(n) ||
      run.settledPoints < n
    )
      conflict('INSUFFICIENT_SETTLED');
    const archived = space.status === 'ARCHIVED';
    const exited = member.status === 'EXITED';
    await tx.space.update({
      where: { id: spaceId },
      data: {
        settledPoints: { decrement: n },
        ...(archived ? { budgetPoints: { decrement: n } } : {}),
      },
    });
    await tx.memberWallet.update({
      where: { tenantId_spaceId_userId: key },
      data: {
        settledPoints: { decrement: n },
        ...(space.type === 'COURSE' && !exited && !archived
          ? { availablePoints: { increment: n } }
          : {}),
        ...(space.type === 'PROJECT' && (archived || exited)
          ? { personalLimitPoints: { decrement: n } }
          : {}),
      },
    });
    if (archived)
      await tx.semesterBudget.update({
        where: { id: space.semesterId },
        data: { regularAvailPoints: { increment: n } },
      });
    else if (exited && space.type === 'COURSE')
      await tx.spaceBalance.update({
        where: { tenantId_spaceId: { tenantId, spaceId } },
        data: { unallocatedPoints: { increment: n } },
      });
    await tx.workflowRun.update({
      where: { id: run.id },
      data: { settledPoints: { decrement: n } },
    });
    if (original.nodeRunId && run.billingUnit === 'PER_STEP') {
      const result = await tx.nodeRun.updateMany({
        where: {
          tenantId,
          workflowRunId: run.id,
          id: original.nodeRunId,
          settledPoints: { gte: n },
        },
        data: { settledPoints: { decrement: n } },
      });
      if (!result.count) conflict('INSUFFICIENT_SETTLED');
    }
  } else if (event === 'REGULAR_ALLOCATION' || event === 'RESERVE_SUPPLEMENT') {
    if (space.status !== 'ACTIVE' || sharedAvailable(space) < BigInt(n))
      conflict('INSUFFICIENT_SPACE_FUNDS');
    if (space.type === 'COURSE') {
      const moved = await tx.spaceBalance.updateMany({
        where: { spaceId, tenantId, unallocatedPoints: { gte: n } },
        data: { unallocatedPoints: { decrement: n } },
      });
      if (!moved.count) conflict('INSUFFICIENT_SPACE_FUNDS');
    }
    const field = event === 'REGULAR_ALLOCATION' ? 'regularAvailPoints' : 'reserveAvailPoints';
    await tx.space.update({ where: { id: spaceId }, data: { budgetPoints: { decrement: n } } });
    await tx.semesterBudget.update({
      where: { id: space.semesterId },
      data: { [field]: { increment: n } },
    });
  } else if (member && member.status === 'ACTIVE' && space.status === 'ACTIVE') {
    const inverse: Record<string, MemberChange['action']> = {
      COURSE_GRANT: 'RECLAIM',
      COURSE_RECLAIM: 'GRANT',
      ADMIN_FROZEN: 'UNFREEZE',
      ADMIN_UNFROZEN: 'FREEZE',
      PROJECT_LIMIT: 'SET_LIMIT',
    };
    const action = inverse[event];
    if (!action) conflict('ENTRY_NOT_REVERSIBLE');
    const points =
      action === 'SET_LIMIT'
        ? Number(member.wallet!.personalLimitPoints) - Math.sign(original.deltaPoints) * n
        : n;
    if (points < 0 || points > 2_147_483_647) conflict('INVALID_LIMIT');
    await moveMemberFunds(tx, space, member, key, { action, points, reason: input.reason });
  } else conflict('ENTRY_NOT_REVERSIBLE');
  const row = await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      targetStudent: original.targetStudent,
      taskId: original.taskId,
      nodeRunId: original.nodeRunId,
      operationKey,
      actorId: actor.userId,
      eventType: 'REVERSED',
      reason: input.reason,
      deltaPoints: original.deltaPoints < 0 ? n : -n,
      reversalOfEntryId: entryId,
      traceId,
    },
  });
  return { id: row.id.toString() };
}
