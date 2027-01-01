import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Invitation } from '@prisma/client';
import type { SessionUser } from '@campus-ai/shared';
import { denied } from './session.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { appendAudit } from '../observability-audit/audit.js';

export const guestName = z
  .string()
  .trim()
  .min(1)
  .max(25)
  .regex(/^[^\p{Cc}<>]+$/u);

export async function phoneHash(tx: Tx, a: SessionUser) {
  const contact = await tx.accountIdentity.findFirst({
    where: {
      tenantId: a.tenantId,
      channel: 'SMS',
      account: { userId: a.userId, user: { status: 'ACTIVE', role: 'STUDENT' } },
    },
    select: { contactHash: true },
  });
  return contact?.contactHash;
}

// Verify the current phone binding again inside the response transaction.
// An invitation is never a substitute for control of that phone.
export async function checkRecipient(tx: Tx, a: SessionUser, item: Invitation) {
  if (item.targetId && item.targetId !== a.userId) denied();
  if (
    item.recipientHash &&
    (!item.targetId || item.status === 'OPEN') &&
    item.recipientHash !== (await phoneHash(tx, a))
  )
    denied();
  if (a.account.startsWith('~guest:') && item.mode !== 'TARGET') denied();
}

export async function authorizeGuest(
  tx: Tx,
  a: SessionUser,
  item: Invitation,
  name: string | undefined,
  traceId: string,
) {
  const { tenantId, userId } = a;
  const [user] = await tx.$queryRaw<
    { account: string }[]
  >`SELECT account FROM "User" WHERE "tenantId"=${tenantId} AND id=${userId} AND status='ACTIVE' AND role='STUDENT' FOR UPDATE`;
  if (!user || !item.recipientHash || item.mode !== 'TARGET') denied();
  await tx.$queryRaw`SELECT id FROM "Account" WHERE "tenantId"=${tenantId} AND "userId"=${userId} FOR UPDATE`;
  await checkRecipient(tx, a, item);
  const old = await tx.identityClaim.findFirst({
    where: { tenantId, userId, status: { in: ['VERIFIED', 'PENDING', 'CONFLICT'] } },
  });
  if (old?.status === 'VERIFIED') return;
  if (old || !user.account.startsWith('~pending:') || !name) conflict('IDENTITY_CONFLICT');
  // This reserved alias cannot match academic rosters. It does not confer any course rights.
  const account = '~guest:' + randomBytes(12).toString('hex');
  await tx.user.update({ where: { id: userId }, data: { account, displayName: name } });
  const claim = await tx.identityClaim.create({
    data: {
      tenantId,
      userId,
      studentNumber: account,
      name,
      status: 'VERIFIED',
      reviewedBy: item.ownerId,
      reviewedAt: new Date(),
    },
  });
  await appendAudit(tx, 'EXTERNAL_PROJECT_MEMBER_VERIFIED', traceId, tenantId, userId, claim.id);
}
