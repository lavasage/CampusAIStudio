import { createHash, createHmac } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 409 | 429 | 503,
    readonly code: string,
  ) {
    super(code);
  }
}

export function configuredTenant(env = process.env) {
  const code = env.CAS_TENANT_CODE?.trim();
  if (code && code.length <= 128) return code;
  if (env.NODE_ENV === 'test' && env.CAS_TENANT_CODE === undefined) return undefined;
  throw new Error('CAS_TENANT_CODE is required');
}

export function setting(env: NodeJS.ProcessEnv, key: string, fallback?: number) {
  const value = env[key] === undefined ? fallback : Number(env[key]);
  if (value === undefined || !Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
    throw new Error('Invalid ' + key);
  return value;
}

// Persistent lookup keys never contain a raw contact, source IP, or employee number.
// Development fixtures can run without a secret. Real deployments must retain the same secret across restarts.
export function lookup(value: string) {
  const secret = process.env.CAS_VERIFICATION_SECRET;
  return (secret ? createHmac('sha256', secret) : createHash('sha256')).update(value).digest('hex');
}
export type Contact = { channel: 'SMS' | 'EMAIL'; address: string; masked: string };
export function parseContact(input: string): Contact | undefined {
  const normalized = input.trim().toLowerCase();
  if (z.string().max(254).email().safeParse(normalized).success) {
    const [name, domain] = normalized.split('@');
    if (name!.length > 64) return;
    return { channel: 'EMAIL', address: normalized, masked: name![0] + '***@' + domain };
  }
  const phone = normalized.replace(/[\s()-]/g, '').replace(/^(?:\+86|0086)/, '');
  if (/^1[3-9]\d{9}$/.test(phone))
    return {
      channel: 'SMS',
      address: '+86' + phone,
      masked: phone.slice(0, 3) + '****' + phone.slice(-4),
    };
}

export function requireContact(value: string) {
  const contact = parseContact(value);
  if (!contact) throw new ApiError(400, 'INVALID_CONTACT');
  return contact;
}

export type Tx = Prisma.TransactionClient;

// A row per subject. The first hit starts a fixed window. PostgreSQL serializes competitors.
export async function admit(
  tx: Tx,
  tenantId: string,
  bucket: string,
  seconds: number,
  limit: number,
) {
  const [row] = await tx.$queryRaw<{ windowStart: Date }[]>`
   INSERT INTO "SecurityBucket" AS b ("tenantId",bucket,"windowStart",used)
   VALUES (${tenantId},${bucket},timezone('UTC',statement_timestamp()),1)
   ON CONFLICT ("tenantId",bucket) DO UPDATE SET
     used=CASE WHEN b."windowStart" <= excluded."windowStart" - ${seconds} * interval '1 second'
               THEN 1 ELSE b.used+1 END,
     "windowStart"=CASE WHEN b."windowStart" <= excluded."windowStart" - ${seconds} * interval '1 second'
               THEN excluded."windowStart" ELSE b."windowStart" END
   WHERE b.used < ${limit} OR b."windowStart" <= excluded."windowStart" - ${seconds} * interval '1 second'
   RETURNING "windowStart"`;
  if (!row) throw new ApiError(429, 'RATE_LIMITED');
  return { tenantId, bucket, windowStart: row.windowStart };
}
