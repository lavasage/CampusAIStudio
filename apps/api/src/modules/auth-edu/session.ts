import { createHash, randomBytes } from 'node:crypto';
import type { OpsLoginRequest, SessionUser } from '@campus-ai/shared';
import type { PrismaClient } from '@prisma/client';
import { appendAudit } from '../observability-audit/audit.js';
import { verifyPassword } from './password.js';

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409,
    readonly code: string,
  ) {
    super(code);
  }
}

export function denied(): never {
  throw new ApiError(403, 'FORBIDDEN');
}

export const cookieName = 'campus_session';
const sessionSeconds = 8 * 60 * 60;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function tokenFrom(header?: string) {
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
  return { tenantId, tokenHash: digest(token) };
}

export function sessionCookie(token?: string) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return `${cookieName}=${token ?? ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? sessionSeconds : 0}${secure}`;
}

export async function login(
  db: PrismaClient,
  input: OpsLoginRequest,
  traceId: string,
  channel: 'campus' | 'ops' = 'campus',
) {
  const candidates =
    !input.tenantCode && channel === 'ops'
      ? await db.user.findMany({
          where: { account: input.account },
          select: { tenant: { select: { id: true, name: true } } },
          take: 2,
        })
      : [];
  const tenant = input.tenantCode
    ? await db.tenant.findUnique({
        where: { code: input.tenantCode },
        select: { id: true, name: true },
      })
    : candidates.length === 1
      ? candidates[0]!.tenant
      : null;
  const record =
    tenant &&
    (await db.user.findUnique({
      where: { tenantId_account: { tenantId: tenant.id, account: input.account } },
      select: { id: true, passwordHash: true },
    }));
  const matches = await verifyPassword(input.password, record?.passwordHash);
  if (!tenant || !record || !matches) {
    await appendAudit(db, 'AUTH_LOGIN_INVALID', traceId, tenant?.id, record?.id);
    throw new ApiError(401, 'INVALID_CREDENTIALS');
  }

  const result = await db.$transaction(async (tx) => {
    // Recheck the verified hash and authority under a row lock before issuing a session.
    const [user] = await tx.$queryRaw<
      (Pick<SessionUser, 'account' | 'role' | 'displayName'> & {
        status: string;
        expiresAt: Date;
      })[]
    >`
      SELECT account, role, "displayName", status,
        timezone('UTC', statement_timestamp()) + ${sessionSeconds} * interval '1 second' AS "expiresAt" FROM "User"
      WHERE "tenantId" = ${tenant.id} AND id = ${record.id} AND "passwordHash" = ${record.passwordHash}
      FOR SHARE`;
    if (!user || user.status !== 'ACTIVE') {
      await appendAudit(
        tx,
        user ? 'AUTH_LOGIN_DISABLED' : 'AUTH_LOGIN_INVALID',
        traceId,
        tenant.id,
        record.id,
      );
      return user ? 'DISABLED' : 'INVALID';
    }
    if ((user.role === 'PLATFORM_OPS') !== (channel === 'ops')) {
      await appendAudit(tx, 'AUTH_CHANNEL_DENIED', traceId, tenant.id, record.id, channel);
      return channel === 'ops' ? 'CAMPUS_CHANNEL_REQUIRED' : 'OPS_CHANNEL_REQUIRED';
    }
    const token =
      Buffer.from(tenant.id).toString('base64url') + '.' + randomBytes(32).toString('base64url');
    const session = await tx.session.create({
      data: {
        tenantId: tenant.id,
        userId: record.id,
        tokenHash: digest(token),
        expiresAt: user.expiresAt,
      },
      select: { id: true },
    });
    await appendAudit(tx, 'AUTH_LOGIN', traceId, tenant.id, record.id, session.id);
    return {
      token,
      user: {
        userId: record.id,
        tenantId: tenant.id,
        tenantName: tenant.name,
        displayName: user.displayName,
        account: user.account,
        role: user.role,
      } satisfies SessionUser,
    };
  });
  if (result === 'DISABLED') throw new ApiError(403, 'ACCOUNT_DISABLED');
  if (result === 'INVALID') throw new ApiError(401, 'INVALID_CREDENTIALS');
  if (result === 'CAMPUS_CHANNEL_REQUIRED' || result === 'OPS_CHANNEL_REQUIRED')
    throw new ApiError(403, result);
  return result;
}

export async function requireSession(db: PrismaClient, header?: string): Promise<SessionUser> {
  const key = tokenFrom(header);
  if (key) {
    const [row] = await db.$queryRaw<(SessionUser & { status: string })[]>`
      SELECT u.id AS "userId", u."tenantId", t.name AS "tenantName", u.account, u."displayName", u.role, u.status
      FROM "Session" s JOIN "User" u ON (u."tenantId", u.id) = (s."tenantId", s."userId")
      JOIN "Tenant" t ON t.id = s."tenantId"
      WHERE s."tenantId" = ${key.tenantId} AND s."tokenHash" = ${key.tokenHash}
        AND s."revokedAt" IS NULL AND s."expiresAt" > timezone('UTC', statement_timestamp())`;
    if (row) {
      const { status, ...user } = row;
      if (status !== 'ACTIVE') throw new ApiError(403, 'ACCOUNT_DISABLED');
      return user;
    }
  }
  throw new ApiError(401, 'SESSION_REQUIRED');
}

export async function logout(db: PrismaClient, traceId: string, header?: string) {
  const key = tokenFrom(header);
  if (!key) return;
  await db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; userId: string }[]>`
      UPDATE "Session" SET "revokedAt" = timezone('UTC', statement_timestamp())
      WHERE "tenantId" = ${key.tenantId} AND "tokenHash" = ${key.tokenHash} AND "revokedAt" IS NULL
      RETURNING id, "userId"`;
    if (row) await appendAudit(tx, 'AUTH_LOGOUT', traceId, key.tenantId, row.userId, row.id);
  });
}
