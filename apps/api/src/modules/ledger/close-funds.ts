import { conflict, type LockedMember, type LockedSpace, type MemberKey, type Tx } from './locks.js';
import { sharedAvailable } from './balances.js';

export async function returnMemberFunds(
  tx: Tx,
  space: LockedSpace,
  member: LockedMember,
  key: MemberKey,
  actorId: string,
  traceId: string,
) {
  const { tenantId, spaceId, userId } = key;
  const refund =
    space.type === 'COURSE'
      ? (member.wallet?.availablePoints ?? 0n) + member.adminFrozenPoints
      : 0n;
  if (member.taskFrozenPoints) conflict('FUNDS_FROZEN');
  if (refund)
    await tx.spaceBalance.update({
      where: { tenantId_spaceId: { tenantId, spaceId } },
      data: { unallocatedPoints: { increment: refund } },
    });
  await tx.memberWallet.updateMany({
    where: key,
    data: { availablePoints: 0n, personalLimitPoints: member.wallet?.settledPoints ?? 0n },
  });
  await tx.spaceMember.update({ where: { id: member.id }, data: { adminFrozenPoints: 0n } });
  await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      actorId,
      targetStudent: userId,
      eventType: 'MEMBER_EXIT',
      deltaPoints: Number(refund),
      reason: 'Member exited',
      traceId,
    },
  });
}

export async function returnSpaceFunds(
  tx: Tx,
  tenantId: string,
  space: LockedSpace,
  actorId: string,
  reason: string,
  traceId: string,
) {
  const spaceId = space.id;
  const refund = sharedAvailable(space);
  if (space.frozenPoints || refund < 0n) conflict('SPACE_IN_FLIGHT');
  await tx.$executeRaw`UPDATE "MemberWallet" SET "availablePoints"=0, "personalLimitPoints"="settledPoints"
    WHERE "tenantId"=${tenantId} AND "spaceId"=${spaceId}`;
  await tx.spaceMember.updateMany({
    where: { tenantId, spaceId },
    data: { adminFrozenPoints: 0n },
  });
  await tx.spaceBalance.updateMany({
    where: { tenantId, spaceId },
    data: { unallocatedPoints: 0n },
  });
  await tx.space.update({
    where: { id: spaceId, tenantId },
    data: { budgetPoints: space.settledPoints },
  });
  await tx.semesterBudget.update({
    where: { id: space.semesterId, tenantId },
    data: { regularAvailPoints: { increment: refund } },
  });
  await tx.walletLedgerEntry.create({
    data: {
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      actorId,
      eventType: 'SPACE_ARCHIVED',
      deltaPoints: Number(refund),
      reason,
      traceId,
    },
  });
}
