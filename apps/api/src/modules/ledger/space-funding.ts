import type { SessionUser, SpaceType } from '@campus-ai/shared';
import { denied } from '../auth-edu/session.js';
import { requirePoints } from './balances.js';
import {
  checkWatermark,
  conflict,
  lockSemester,
  semesterView,
  type LockedSpace,
  type Tx,
} from './locks.js';

export async function openSpaceBalance(tx: Tx, tenantId: string, spaceId: string, type: SpaceType) {
  if (type === 'COURSE') await tx.spaceBalance.create({ data: { tenantId, spaceId } });
}

export async function recordHandover(
  tx: Tx,
  actor: SessionUser,
  spaceId: string,
  previous: string,
  next: string,
  traceId: string,
) {
  await tx.walletLedgerEntry.create({
    data: {
      tenantId: actor.tenantId,
      spaceId,
      actorId: actor.userId,
      eventType: 'SPACE_HANDOVER',
      reason: previous + ' → ' + next,
      deltaPoints: 0,
      traceId,
    },
  });
}

export async function fundSpace(
  tx: Tx,
  actor: SessionUser,
  space: LockedSpace,
  source: 'REGULAR' | 'RESERVE',
  points: number,
  reason: string,
  traceId: string,
  operationKey?: string,
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  requirePoints(points);
  const { tenantId } = actor;
  const { id: spaceId, semesterId } = space;
  const field = source === 'REGULAR' ? 'regularAvailPoints' : 'reserveAvailPoints';
  const eventType = source === 'REGULAR' ? 'REGULAR_ALLOCATION' : 'RESERVE_SUPPLEMENT';
  if (operationKey) {
    const prior = await tx.walletLedgerEntry.findUnique({
      where: { tenantId_operationKey: { tenantId, operationKey } },
    });
    if (prior) {
      if (
        prior.spaceId !== spaceId ||
        prior.actorId !== actor.userId ||
        prior.reason !== reason ||
        prior.deltaPoints !== points ||
        prior.eventType !== eventType
      )
        conflict('IDEMPOTENCY_CONFLICT');
      return { id: String(prior.id) };
    }
  }
  const debit = await tx.semesterBudget.updateMany({
    where: { tenantId, id: semesterId, [field]: { gte: points } },
    data: { [field]: { decrement: points } },
  });
  if (!debit.count)
    conflict(source === 'RESERVE' ? 'INSUFFICIENT_RESERVE' : 'INSUFFICIENT_REGULAR');
  await tx.space.update({
    where: { id: spaceId, tenantId },
    data: { budgetPoints: { increment: points } },
  });
  if (space.type === 'COURSE')
    await tx.spaceBalance.upsert({
      where: { tenantId_spaceId: { tenantId, spaceId } },
      create: { tenantId, spaceId, unallocatedPoints: points },
      update: { unallocatedPoints: { increment: points } },
    });
  const entry = await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId,
      actorId: actor.userId,
      approver: actor.userId,
      eventType,
      operationKey,
      reason,
      deltaPoints: points,
      traceId,
    },
  });
  return { id: entry.id.toString() };
}

export async function controlBudget(
  tx: Tx,
  actor: SessionUser,
  semesterId: string,
  paused: boolean,
  reason: string,
  traceId: string,
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  const { tenantId } = actor;
  await lockSemester(tx, tenantId, semesterId);
  const budget = await semesterView(tx, tenantId, semesterId);
  if (!paused) checkWatermark(budget, 0n);
  if (budget.isPausedByAdmin !== paused) {
    await tx.semesterBudget.update({
      where: { id: semesterId, tenantId },
      data: { isPausedByAdmin: paused },
    });
    await tx.walletLedgerEntry.create({
      data: {
        tenantId,
        semesterId,
        actorId: actor.userId,
        eventType: paused ? 'ORDERS_PAUSED' : 'ORDERS_RESUMED',
        reason,
        deltaPoints: 0,
        traceId,
      },
    });
  }
  return { id: semesterId };
}
