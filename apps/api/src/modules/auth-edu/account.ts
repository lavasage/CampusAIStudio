import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { AuthContact, AuthPassword, LoginCode, SessionUser } from '@campus-ai/shared';
import { appendAudit } from '../observability-audit/audit.js';
import {
  admit,
  ApiError,
  lookup,
  requireContact,
  setting,
  type Tx,
  type Contact,
} from './auth-security.js';
import { accountForContact, consumeCode, type VerificationConfig } from './verification.js';
import { issueSession, tokenFrom } from './session.js';
import { hashPassword } from './password.js';

type Tenant = { id: string; name: string };
const invalid = () => new ApiError(400, 'INVALID_VERIFICATION');
const identityData = (contact: Contact) => ({
  contactHash: lookup(contact.address),
  masked: contact.masked,
  channel: contact.channel,
});

async function uniqueMutation<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
      throw invalid();
    throw error;
  }
}

export async function registerStudent(
  db: PrismaClient,
  tenant: Tenant,
  config: VerificationConfig,
  input: AuthPassword,
  traceId: string,
) {
  const contact = requireContact(input.contact);
  const tenantId = tenant.id;
  const result = await uniqueMutation(() =>
    db.$transaction(async (tx) => {
      if (!(await consumeCode(tx, config, tenantId, contact, 'REGISTER', input.code, null)))
        return null;
      if (await accountForContact(tx, tenantId, lookup(contact.address))) return null;
      const passwordHash = await hashPassword(input.password);
      const user = await tx.user.create({
        data: {
          tenantId,
          account: '~pending:' + randomUUID(),
          displayName: '新同学',
          role: 'STUDENT',
          passwordHash: 'ACCOUNT_ONLY',
        },
      });
      const account = await tx.account.create({
        data: { tenantId, userId: user.id, passwordHash },
      });
      await tx.accountIdentity.create({
        data: { tenantId, accountId: account.id, ...identityData(contact) },
      });
      await appendAudit(tx, 'ACCOUNT_REGISTERED', traceId, tenantId, user.id, contact.channel);
      return issueSession(
        tx,
        {
          userId: user.id,
          tenantId,
          tenantName: tenant.name,
          displayName: user.displayName,
          account: user.account,
          role: user.role,
        },
        traceId,
      );
    }),
  );
  if (!result) throw invalid();
  return { user: result.user, token: result.token };
}

export async function studentAccount(db: Tx, actor: SessionUser) {
  if (actor.role !== 'STUDENT') throw new ApiError(403, 'FORBIDDEN');
  const profile = await db.account.findUnique({
    where: { tenantId_userId: { tenantId: actor.tenantId, userId: actor.userId } },
    select: {
      id: true,
      securityVersion: true,
      identities: { select: { channel: true, masked: true, contactHash: true } },
    },
  });
  if (!profile) throw new ApiError(403, 'FORBIDDEN');
  return profile;
}

// Security changes share a user lock with login and recheck the session after waiting.
async function lockAccount(
  tx: Tx,
  tenantId: string,
  userId: string,
  actor?: SessionUser,
  cookie?: string,
) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User"
   WHERE "tenantId"=${tenantId} AND id=${userId} AND status='ACTIVE' AND role='STUDENT' FOR UPDATE`;
  if (!row) return null;
  if (actor) {
    const key = tokenFrom(cookie);
    if (
      !key ||
      actor.tenantId !== tenantId ||
      userId !== actor.userId ||
      key.tenantId !== tenantId ||
      !(await tx.session.findFirst({
        where: {
          tenantId,
          userId,
          tokenHash: key.tokenHash,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
        select: { id: true },
      }))
    )
      throw new ApiError(401, 'SESSION_REQUIRED');
  }
  return tx.account.findUnique({
    where: { tenantId_userId: { tenantId, userId } },
    select: {
      id: true,
      securityVersion: true,
      identities: { select: { id: true, channel: true, contactHash: true } },
    },
  });
}

export async function loginCode(
  db: PrismaClient,
  tenant: Tenant,
  config: VerificationConfig,
  input: LoginCode,
  traceId: string,
  source: string,
) {
  if (!config.smsLogin) throw new ApiError(503, 'CHANNEL_DISABLED');
  const contact = requireContact(input.contact);
  if (contact.channel !== 'SMS') throw invalid();
  const tenantId = tenant.id;
  const contactHash = lookup(contact.address);
  const result = await db.$transaction(async (tx) => {
    // Bound guesses by source even for a nonexistent challenge. A separate
    // bucket keeps phone login available to users locked out of password login.
    const reservation = await admit(
      tx,
      tenantId,
      'login-code-source:' + lookup(source),
      900,
      setting(process.env, 'CAS_LOGIN_SOURCE_LIMIT', 120),
    );
    const linked = await accountForContact(tx, tenantId, contactHash);
    const profile = linked && (await lockAccount(tx, tenantId, linked.userId));
    if (
      !linked ||
      !profile ||
      profile.id !== linked.id ||
      !profile.identities.some((i) => i.channel === 'SMS' && i.contactHash === contactHash) ||
      !(await consumeCode(tx, config, tenantId, contact, 'LOGIN', input.code, profile))
    ) {
      await appendAudit(tx, 'AUTH_CODE_INVALID', traceId, tenantId);
      return null;
    }
    const userId = linked.userId;
    const user = await tx.user.findUniqueOrThrow({
      where: { tenantId_id: { tenantId, id: userId } },
      select: { role: true, displayName: true, account: true },
    });
    await tx.securityBucket.updateMany({
      where: { ...reservation, used: { gt: 0 } },
      data: { used: { decrement: 1 } },
    });
    await tx.securityBucket.deleteMany({ where: { tenantId, bucket: 'login:' + lookup(userId) } });
    return issueSession(tx, { ...user, userId, tenantId, tenantName: tenant.name }, traceId);
  });
  if (!result) throw invalid();
  return result;
}

export async function changePassword(
  db: PrismaClient,
  tenantId: string,
  config: VerificationConfig,
  input: AuthPassword,
  traceId: string,
  actor?: SessionUser,
  cookie?: string,
) {
  const contact = requireContact(input.contact);
  const contactHash = lookup(contact.address);
  const purpose = actor ? 'CHANGE_PASSWORD' : 'RESET';
  const changed = await db.$transaction(async (tx) => {
    const linked = await accountForContact(tx, tenantId, contactHash);
    const userId = actor?.userId ?? linked?.userId;
    if (!userId) return false;
    const account = await lockAccount(tx, tenantId, userId, actor, cookie);
    if (
      !account ||
      !account.identities.some((i) => i.contactHash === contactHash) ||
      !(await consumeCode(tx, config, tenantId, contact, purpose, input.code, account))
    )
      return false;
    const passwordHash = await hashPassword(input.password);
    await tx.account.update({
      where: { id: account.id },
      data: { passwordHash, securityVersion: { increment: 1 } },
    });
    await tx.session.updateMany({
      where: { tenantId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.securityBucket.deleteMany({ where: { tenantId, bucket: 'login:' + lookup(userId) } });
    await appendAudit(
      tx,
      actor ? 'ACCOUNT_PASSWORD_CHANGED' : 'ACCOUNT_PASSWORD_RESET',
      traceId,
      tenantId,
      userId,
      contact.channel,
    );
    return true;
  });
  if (!changed) throw invalid();
  return { ok: true as const };
}

export async function updateContacts(
  db: PrismaClient,
  actor: SessionUser,
  config: VerificationConfig,
  input: AuthContact,
  traceId: string,
  cookie?: string,
) {
  const { tenantId, userId } = actor;
  const contact = requireContact(input.contact);
  const old = 'oldContact' in input ? requireContact(input.oldContact) : null;
  const changed = await uniqueMutation(() =>
    db.$transaction(async (tx) => {
      const account = await lockAccount(tx, tenantId, userId, actor, cookie);
      if (!account) return false;
      const existing = account.identities.find((i) => i.channel === contact.channel);
      if (old && 'oldCode' in input) {
        if (
          !existing ||
          existing.contactHash !== lookup(old.address) ||
          old.address === contact.address ||
          !(await consumeCode(tx, config, tenantId, old, 'CHANGE_OLD', input.oldCode, account))
        )
          return false;
      } else if (existing) return false;
      if (
        !(await consumeCode(
          tx,
          config,
          tenantId,
          contact,
          old ? 'CHANGE_NEW' : 'ADD_CONTACT',
          input.code,
          account,
        )) ||
        (await accountForContact(tx, tenantId, lookup(contact.address)))
      )
        return false;
      if (existing)
        await tx.accountIdentity.update({
          where: { id: existing.id },
          data: { ...identityData(contact), verifiedAt: new Date() },
        });
      else
        await tx.accountIdentity.create({
          data: { tenantId, accountId: account.id, ...identityData(contact) },
        });
      await tx.account.update({
        where: { id: account.id },
        data: { securityVersion: { increment: 1 } },
      });
      await appendAudit(
        tx,
        old ? 'ACCOUNT_CONTACT_CHANGED' : 'ACCOUNT_CONTACT_ADDED',
        traceId,
        tenantId,
        userId,
        contact.channel,
      );
      return true;
    }),
  );
  if (!changed) throw invalid();
  return { ok: true as const };
}
