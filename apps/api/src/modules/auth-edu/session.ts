import { createHash, randomBytes } from 'node:crypto';
import type { OpsLoginRequest, SessionUser } from '@campus-ai/shared';
import type { PrismaClient } from '@prisma/client';
import { appendAudit } from '../observability-audit/audit.js';
import { verifyPassword } from './password.js';

import {
  admit,
  ApiError,
  configuredTenant,
  lookup,
  parseContact,
  setting,
  type Tx,
} from './auth-security.js';
export { ApiError } from './auth-security.js';

export function denied(): never {
  throw new ApiError(403, 'FORBIDDEN');
}

export const cookieName = 'campus_session';
const sessionSeconds = 8 * 60 * 60;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

export function tokenFrom(header?: string) {
  const entries = header
    ?.split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(cookieName + '='));
  if (entries?.length !== 1) return;
  const token = entries[0]!.slice(cookieName.length + 1);
  const match = /^([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match) return;
  const tenantId = Buffer.from(match[1]!, 'base64url').toString();
  if (
    !tenantId ||
    tenantId.includes('\0') ||
    Buffer.from(tenantId).toString('base64url') !== match[1]
  )
    return;
  return { tenantId, tokenHash: digest(token), token };
}

export function sessionCookie(token?: string) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${cookieName}=${token ?? ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionSeconds : 0}${secure}`;
}

export async function issueSession(tx: Tx, user: SessionUser, traceId: string) {
  const { tenantId, userId } = user;
  const token =
    Buffer.from(tenantId).toString('base64url') + '.' + randomBytes(32).toString('base64url');
  const session = await tx.session.create({
    data: {
      tenantId,
      userId,
      tokenHash: digest(token),
      expiresAt: new Date(Date.now() + sessionSeconds * 1000),
    },
    select: { id: true },
  });
  await appendAudit(tx, 'AUTH_LOGIN', traceId, tenantId, userId, session.id);
  return { token, user };
}

export async function login(
  db: PrismaClient,
  input: OpsLoginRequest & { tenantCode?: string },
  traceId: string,
  channel: 'campus' | 'ops' = 'campus',
  source = 'local',
) {
  const deployment = configuredTenant();
  if (deployment && input.tenantCode !== undefined) throw new ApiError(400, 'INVALID_REQUEST');
  const code = deployment ?? input.tenantCode;
  const candidates =
    !code && channel === 'ops'
      ? await db.user.findMany({
          where: { account: input.account },
          select: { tenant: { select: { id: true, name: true } } },
          take: 2,
        })
      : [];
  const tenant = code
    ? await db.tenant.findUnique({ where: { code }, select: { id: true, name: true } })
    : candidates.length === 1
      ? candidates[0]!.tenant
      : null;
  if (!tenant) {
    await verifyPassword(input.password);
    await appendAudit(db, 'AUTH_LOGIN_INVALID', traceId);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }
  const tenantId = tenant.id;
  const contact = parseContact(input.account);
  const contactHash = contact && lookup(contact.address);
  const allowDemo =
    !deployment || (process.env.NODE_ENV === 'test' && process.env.CAS_DEMO_ACCOUNTS === '1');
  const direct = await db.user.findFirst({
    where: {
      tenantId,
      account: input.account,
      accountProfile: null,
      ...(!allowDemo && { role: { not: 'STUDENT' as const } }),
    },
    select: { id: true, passwordHash: true },
  });
  // A verified campus number is an alias of the personal account. Never try the
  // old roster password or a self-asserted pending number.
  const verifiedNumber = { studentNumber: input.account, status: 'VERIFIED' };
  const student =
    !direct && channel === 'campus'
      ? await db.account.findFirst({
          where: {
            tenantId,
            user: {
              role: 'STUDENT',
              account: input.account,
              identityClaims: { some: verifiedNumber },
            },
          },
          select: { id: true, userId: true, passwordHash: true },
        })
      : null;
  const identity =
    contactHash && !direct && !student
      ? await db.accountIdentity.findUnique({
          where: { tenantId_contactHash: { tenantId, contactHash } },
          select: { account: { select: { id: true, userId: true, passwordHash: true } } },
        })
      : null;
  const personal = student ?? identity?.account;
  const userId = direct?.id ?? personal?.userId;
  const expected = direct?.passwordHash ?? personal?.passwordHash;
  const reserved = await db.$transaction(async (tx) => {
    const sourceKey = await admit(
      tx,
      tenantId,
      'login-source:' + lookup(source),
      900,
      setting(process.env, 'CAS_LOGIN_SOURCE_LIMIT', 120),
    );
    const accountKey = await admit(
      tx,
      tenantId,
      'login:' + lookup(userId ?? contact?.address ?? input.account),
      900,
      setting(process.env, 'CAS_LOGIN_LIMIT', 8),
    );
    return { sourceKey, accountKey };
  });
  const matches = await verifyPassword(input.password, expected);
  if (!matches || !userId) {
    await appendAudit(db, 'AUTH_LOGIN_INVALID', traceId, tenantId, userId);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }
  const result = await db.$transaction(async (tx) => {
    // All credential mutations lock User before Account and Session. Recheck after scrypt.
    const [user] = await tx.$queryRaw<
      (Pick<SessionUser, 'role' | 'account' | 'displayName'> & {
        status: string;
        passwordHash: string;
      })[]
    >`
     SELECT role,account,"displayName",status,"passwordHash" FROM "User"
     WHERE "tenantId"=${tenantId} AND id=${userId} FOR SHARE`;
    if (!user) return 'INVALID';
    const profile = await tx.account.findUnique({
      where: { tenantId_userId: { tenantId, userId } },
      include: { identities: true },
    });
    if (
      personal
        ? profile?.id !== personal.id ||
          profile.passwordHash !== expected ||
          user.role !== 'STUDENT' ||
          (student
            ? user.account !== input.account ||
              !(await tx.identityClaim.findFirst({
                where: { tenantId, userId, ...verifiedNumber },
                select: { id: true },
              }))
            : !profile.identities.some((i) => i.contactHash === contactHash))
        : profile ||
          user.account !== input.account ||
          user.passwordHash !== expected ||
          (user.role === 'STUDENT' && !allowDemo)
    )
      return 'INVALID';
    if (user.status !== 'ACTIVE') {
      await appendAudit(tx, 'AUTH_LOGIN_DISABLED', traceId, tenantId, userId);
      return 'DISABLED';
    }
    if ((user.role === 'PLATFORM_OPS') !== (channel === 'ops')) {
      await appendAudit(tx, 'AUTH_CHANNEL_DENIED', traceId, tenantId, userId, channel);
      return channel === 'ops' ? 'CAMPUS_CHANNEL_REQUIRED' : 'OPS_CHANNEL_REQUIRED';
    }
    // A valid login clears this account's failures, never those of a shared campus IP.
    // Match the exact reservation window in case it rolled over during password verification.
    await tx.securityBucket.updateMany({
      where: { ...reserved.sourceKey, used: { gt: 0 } },
      data: { used: { decrement: 1 } },
    });
    await tx.securityBucket.deleteMany({ where: reserved.accountKey });
    return issueSession(
      tx,
      {
        userId,
        tenantId,
        tenantName: tenant.name,
        displayName: user.displayName,
        account: user.account,
        role: user.role,
      },
      traceId,
    );
  });
  if (result === 'DISABLED') throw new ApiError(403, 'ACCOUNT_DISABLED');
  if (result === 'INVALID') throw new ApiError(401, 'INVALID_CREDENTIALS');
  if (typeof result === 'string') throw new ApiError(403, result);
  return result;
}

export async function requireSession(
  db: PrismaClient,
  header?: string,
  renew?: (cookie: string) => void,
  force = false,
  scope: 'business' | 'account' = 'business',
): Promise<SessionUser> {
  const key = tokenFrom(header);
  const code = configuredTenant() ?? null;
  if (key) {
    const [row] = await db.$queryRaw<
      (SessionUser & { status: string; expiresAt: Date; verified: boolean })[]
    >`
      SELECT u.id AS "userId", u."tenantId", t.name AS "tenantName", u.account, u."displayName", u.role, u.status, s."expiresAt", (u.role <> 'STUDENT' OR EXISTS (SELECT 1 FROM "IdentityClaim" c WHERE c."tenantId"=u."tenantId" AND c."userId"=u.id AND c.status='VERIFIED')) AS verified
      FROM "Session" s JOIN "User" u ON (u."tenantId", u.id) = (s."tenantId", s."userId")
      JOIN "Tenant" t ON t.id = s."tenantId"
      WHERE s."tenantId" = ${key.tenantId} AND s."tokenHash" = ${key.tokenHash}
        AND (${code}::text IS NULL OR t.code=${code})
        AND s."revokedAt" IS NULL AND s."expiresAt" > timezone('UTC', statement_timestamp())`;
    if (row) {
      const { status, expiresAt, verified, ...user } = row;
      if (status === 'ACTIVE' && scope === 'business' && code && !verified) denied();
      if (status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_DISABLED');
      if (renew && (force || expiresAt.getTime() - Date.now() <= 3600000)) {
        const updated = await db.session.updateMany({
          where: {
            tenantId: key.tenantId,
            tokenHash: key.tokenHash,
            userId: user.userId,
            revokedAt: null,
            expiresAt: { gt: new Date() },
            user: { status: 'ACTIVE' },
          },
          data: { expiresAt: new Date(Date.now() + sessionSeconds * 1000) },
        });
        if (!updated.count) throw new ApiError(401, 'SESSION_REQUIRED');
        renew(sessionCookie(key.token));
      }
      return user;
    }
  }
  throw new ApiError(401, 'SESSION_REQUIRED');
}

export async function logout(db: PrismaClient, traceId: string, header?: string) {
  const key = tokenFrom(header);
  if (!key) return;
  const code = configuredTenant() ?? null;
  await db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; userId: string }[]>`
      UPDATE "Session" SET "revokedAt" = timezone('UTC', statement_timestamp())
      WHERE "tenantId" = ${key.tenantId} AND "tokenHash" = ${key.tokenHash} AND "revokedAt" IS NULL
       AND (${code}::text IS NULL OR "tenantId"=(SELECT id FROM "Tenant" WHERE code=${code}))
      RETURNING id, "userId"`;
    if (row) await appendAudit(tx, 'AUTH_LOGOUT', traceId, key.tenantId, row.userId, row.id);
  });
}
