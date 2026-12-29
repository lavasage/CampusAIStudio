import { createHash } from 'node:crypto';
import type { MemberChange, SessionUser } from '@campus-ai/shared';
import type { WalletLedgerEntry } from '@prisma/client';
import { ApiError, denied } from '../auth-edu/session.js';
import {
  conflict,
  lockFundingSpace,
  lockMember,
  requireActiveMember,
  type LockedMember,
  type LockedSpace,
  type MemberKey,
  type Tx,
} from './locks.js';
import { personalAvailable, requirePoints } from './balances.js';

export async function openMemberWallets(
  tx: Tx,
  actor: SessionUser,
  spaceId: string,
  users: { id: string; account: string }[],
  traceId: string,
) {
  const { tenantId } = actor;
  await tx.memberWallet.createMany({
    data: users.map((u) => ({ tenantId, spaceId, userId: u.id })),
  });
  await tx.walletLedgerEntry.createMany({
    data: users.map((u) => ({
      tenantId,
      spaceId,
      actorId: actor.userId,
      targetStudent: u.id,
      eventType: 'ROSTER_ADDED',
      deltaPoints: 0,
      reason: u.account,
      traceId,
    })),
  });
}

export async function moveMemberFunds(
  tx: Tx,
  space: LockedSpace,
  member: LockedMember,
  key: MemberKey,
  change: MemberChange,
) {
  const { points, action } = change;
  requirePoints(points, action === 'SET_LIMIT');
  const n = BigInt(points);
  const where = { tenantId_spaceId_userId: key };
  const available = personalAvailable(space, member);
  const anyFrozen = member.adminFrozenPoints > 0n || member.taskFrozenPoints > 0n;
  if (action === 'SET_LIMIT') {
    if (space.type !== 'PROJECT') conflict('PROJECT_REQUIRED');
    const delta = n - (member.wallet?.personalLimitPoints ?? 0n);
    if (delta < 0n && anyFrozen) conflict('FUNDS_FROZEN');
    if (n < (member.wallet?.settledPoints ?? 0n)) conflict('LIMIT_BELOW_SETTLED');
    await tx.memberWallet.upsert({
      where,
      create: { ...key, personalLimitPoints: n },
      update: { personalLimitPoints: n },
    });
    return { eventType: 'PROJECT_LIMIT', deltaPoints: Number(delta) };
  }
  if (action === 'GRANT' || action === 'RECLAIM') {
    if (space.type !== 'COURSE') conflict('COURSE_REQUIRED');
    if (action === 'RECLAIM' && anyFrozen) conflict('FUNDS_FROZEN');
    if (action === 'RECLAIM' && available < n) conflict('INSUFFICIENT_MEMBER_FUNDS');
    const delta = action === 'GRANT' ? points : -points;
    const moved = await tx.spaceBalance.updateMany({
      where: {
        tenantId: key.tenantId,
        spaceId: key.spaceId,
        ...(action === 'GRANT' ? { unallocatedPoints: { gte: n } } : {}),
      },
      data: { unallocatedPoints: { decrement: delta } },
    });
    if (!moved.count) conflict('INSUFFICIENT_SPACE_FUNDS');
    await tx.memberWallet.upsert({
      where,
      create: { ...key, availablePoints: delta },
      update: { availablePoints: { increment: delta } },
    });
    return {
      eventType: action === 'GRANT' ? 'COURSE_GRANT' : 'COURSE_RECLAIM',
      deltaPoints: delta,
    };
  }
  const freeze = action === 'FREEZE';
  if (freeze && available < n) conflict('INSUFFICIENT_MEMBER_FUNDS');
  if (!freeze && member.adminFrozenPoints < n) conflict('INSUFFICIENT_ADMIN_FREEZE');
  const delta = freeze ? points : -points;
  await tx.spaceMember.update({
    where: { id: member.id },
    data: { adminFrozenPoints: { increment: delta } },
  });
  if (space.type === 'COURSE')
    await tx.memberWallet.update({ where, data: { availablePoints: { decrement: delta } } });
  return { eventType: freeze ? 'ADMIN_FROZEN' : 'ADMIN_UNFROZEN', deltaPoints: points };
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function scopedChangeKeys(
  spaceId: string,
  actorId: string,
  requestKey: string,
  change: MemberChange,
) {
  const grant = JSON.stringify(['COURSE_GRANT', spaceId, actorId, requestKey]);
  const prefix = 'MEMBER-CHANGE:' + digest(grant) + ':';
  return {
    grant,
    prefix,
    operation: change.action === 'GRANT' ? grant : prefix + change.action + ':' + change.points,
  };
}

type Receipt = Pick<
  WalletLedgerEntry,
  | 'id'
  | 'spaceId'
  | 'targetStudent'
  | 'actorId'
  | 'operationKey'
  | 'deltaPoints'
  | 'reason'
  | 'approver'
>;

function sameAdjustment(old: Receipt, target: MemberKey, change: MemberChange, approver?: string) {
  return (
    old.spaceId === target.spaceId &&
    old.targetStudent === target.userId &&
    (change.action !== 'GRANT' || old.deltaPoints === change.points) &&
    old.reason === change.reason &&
    old.approver === (approver ?? null)
  );
}

async function interventionReceipts(
  tx: Tx,
  tenantId: string,
  requestKey: string,
  prefix: string,
): Promise<Receipt[]> {
  // Different semesters have independent funding locks. Serialize this approval before reading
  // its receipt so that even competing changes to its action or absolute SET_LIMIT see the winner.
  const lockKey = JSON.stringify([tenantId, prefix]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
  const current = await tx.walletLedgerEntry.findFirst({
    where: { tenantId, operationKey: { startsWith: prefix } },
  });
  if (current) return [current];

  // Old approvals included their space and submitting admin in the key. Reconstruct each
  // candidate using the stored scope, including the hashed keys for non-grant adjustments.
  return tx.$queryRaw<Receipt[]>`SELECT e.id, e."spaceId", e."targetStudent", e."actorId",
      e."operationKey", e."deltaPoints", e.reason, e.approver FROM "WalletLedgerEntry" e
    CROSS JOIN LATERAL (SELECT array_to_json(ARRAY['COURSE_GRANT', e."spaceId", e."actorId", ${requestKey}]::text[])::text AS grant_key) k
    WHERE e."tenantId" = ${tenantId} AND e.approver IS NOT NULL AND CASE
      WHEN starts_with(e."operationKey", '["COURSE_GRANT",') THEN e."operationKey" = k.grant_key
      WHEN starts_with(e."operationKey", 'MEMBER-CHANGE:') THEN
        split_part(e."operationKey", ':', 2) = encode(sha256(convert_to(k.grant_key, 'UTF8')), 'hex')
      ELSE FALSE END
    ORDER BY e.id`;
}

export async function adjustMember(
  tx: Tx,
  actor: SessionUser,
  spaceId: string,
  userId: string,
  change: MemberChange,
  traceId: string,
  options: { approver?: string; requestKey?: string } = {},
) {
  const { tenantId } = actor;
  const key = { tenantId, spaceId, userId };
  const requestKey = options.requestKey?.trim();
  const admin = actor.role === 'SCHOOL_ADMIN';
  let operationKey: string | undefined;
  if (admin) {
    if (!requestKey) throw new ApiError(400, 'IDEMPOTENCY_KEY_REQUIRED');
    if (!options.approver?.trim() || !change.reason.trim())
      throw new ApiError(400, 'INTERVENTION_APPROVAL_REQUIRED');
    const prefix = 'INTERVENTION:' + digest(requestKey) + ':';
    operationKey = prefix + change.action + ':' + change.points;
    const receipts = await interventionReceipts(tx, tenantId, requestKey, prefix);
    if (receipts.length) {
      const old = receipts.find(
        (row) =>
          sameAdjustment(row, key, change, options.approver) &&
          (row.operationKey === operationKey ||
            row.operationKey ===
              scopedChangeKeys(spaceId, row.actorId, requestKey, change).operation),
      );
      if (!old) conflict('IDEMPOTENCY_CONFLICT');
      return { id: old.id.toString() };
    }
  }
  const space = await lockFundingSpace(tx, tenantId, spaceId);
  if (
    !admin &&
    (actor.role !== 'TEACHER' || space.ownerId !== actor.userId || options.approver !== undefined)
  )
    denied();
  const member = await lockMember(tx, key);
  requireActiveMember(member);
  if (!admin && requestKey) {
    const keys = scopedChangeKeys(spaceId, actor.userId, requestKey, change);
    operationKey = keys.operation;
    const old = await tx.walletLedgerEntry.findFirst({
      where: {
        tenantId,
        spaceId,
        actorId: actor.userId,
        OR: [{ operationKey: keys.grant }, { operationKey: { startsWith: keys.prefix } }],
      },
    });
    if (old) {
      if (old.operationKey !== operationKey || !sameAdjustment(old, key, change))
        conflict('IDEMPOTENCY_CONFLICT');
      return { id: old.id.toString() };
    }
  }
  const movement = await moveMemberFunds(tx, space, member, key, change);
  const entry = await tx.walletLedgerEntry.create({
    data: {
      ...movement,
      tenantId,
      spaceId,
      semesterId: space.semesterId,
      targetStudent: userId,
      actorId: actor.userId,
      approver: options.approver,
      reason: change.reason,
      operationKey,
      traceId,
    },
  });
  return { id: entry.id.toString() };
}
