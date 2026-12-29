import { randomBytes, createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { VerificationPurpose } from '@campus-ai/shared';
import {
  admit,
  ApiError,
  configuredTenant,
  lookup,
  requireContact,
  setting,
  type Contact,
  type Tx,
} from './auth-security.js';

type Channel = Contact['channel'];
type Message = {
  to: string;
  channel: Channel;
  purpose: VerificationPurpose;
  code: string;
  ttlSeconds: number;
  requestId: string;
};
type Outcome = 'sent' | 'throttled' | 'timeouts' | 'providerErrors';
type Sender = (message: Message) => Promise<Outcome>;
const devKey = randomBytes(32);
const inbox = new Map<string, { code: string; expires: number }>();
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const inboxKey = (address: string, purpose: VerificationPurpose) =>
  JSON.stringify([configuredTenant(), lookup(address), purpose]);

function canReadInbox() {
  return (
    process.env.NODE_ENV === 'test' &&
    process.env.CAS_TEST_INBOX === '1' &&
    process.env.CAS_VERIFICATION_MODE === 'mock' &&
    !!configuredTenant()
  );
}

// The browser never gets a read endpoint. Tests import this function in the same API process.
export function takeTestCode(contact: string, purpose: VerificationPurpose) {
  if (!canReadInbox()) return;
  const key = inboxKey(requireContact(contact).address, purpose);
  const message = inbox.get(key);
  inbox.delete(key);
  return message && message.expires > Date.now() ? message.code : undefined;
}

function flag(env: NodeJS.ProcessEnv, key: string, fallback = false) {
  const value = env[key];
  if (value === undefined) return fallback;
  if (value !== '1' && value !== '0') throw new Error('Invalid ' + key);
  return value === '1';
}
function required(env: NodeJS.ProcessEnv, key: string) {
  const value = env[key]?.trim();
  if (!value) throw new Error('Missing ' + key);
  return value;
}

// Contract for an authorized SMS/mail relay. No retries after uncertain delivery.
function relay(env: NodeJS.ProcessEnv, prefix: string, transport: typeof fetch): Sender {
  const url = URL.parse(required(env, prefix + 'URL'));
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid ' + prefix + 'URL');
  const token = required(env, prefix + 'TOKEN'),
    template = required(env, prefix + 'TEMPLATE');
  const timeout = setting(env, 'CAS_VERIFICATION_TIMEOUT_MS', 5000);
  return async (message) => {
    const signal = AbortSignal.timeout(timeout);
    try {
      const response = await transport(url, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'idempotency-key': message.requestId,
        },
        body: JSON.stringify({ ...message, template }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 429 ? 'throttled' : 'providerErrors';
      }
      const result: unknown = await response.json();
      return result && typeof result === 'object' && 'sent' in result && result.sent === true
        ? 'sent'
        : 'providerErrors';
    } catch {
      return signal.aborted ? 'timeouts' : 'providerErrors';
    }
  };
}

export function verificationConfig(env: NodeJS.ProcessEnv, transport: typeof fetch = fetch) {
  const mode = env.CAS_VERIFICATION_MODE ?? (env.NODE_ENV === 'production' ? 'http' : 'mock');
  if (!['mock', 'http'].includes(mode)) throw new Error('Invalid CAS_VERIFICATION_MODE');
  const simulated = mode === 'mock';
  const inboxEnabled = flag(env, 'CAS_TEST_INBOX');
  if (
    (env.NODE_ENV === 'production' && simulated) ||
    (inboxEnabled && (env.NODE_ENV !== 'test' || !simulated)) ||
    (flag(env, 'CAS_DEMO_ACCOUNTS') && (env.NODE_ENV !== 'test' || !simulated))
  )
    throw new Error('Simulated verification is restricted');
  if (!simulated && (env.CAS_VERIFICATION_SECRET?.trim().length ?? 0) < 32)
    throw new Error('CAS_VERIFICATION_SECRET must contain at least 32 characters');
  function channel(name: Channel) {
    const prefix = 'CAS_' + name + '_';
    if (!flag(env, prefix + 'ENABLED', simulated)) return null;
    const limit = setting(env, prefix + 'DAILY_LIMIT', simulated ? 1000 : undefined);
    const price = simulated
      ? Number(env[prefix + 'UNIT_MICROS'] ?? 0)
      : setting(env, prefix + 'UNIT_MICROS');
    if (!Number.isSafeInteger(price) || price < 0)
      throw new Error('Invalid ' + prefix + 'UNIT_MICROS');
    const budget =
      simulated && env[prefix + 'DAILY_BUDGET_MICROS'] === undefined
        ? Number.MAX_SAFE_INTEGER
        : setting(env, prefix + 'DAILY_BUDGET_MICROS');
    const send: Sender = simulated ? async () => 'sent' : relay(env, prefix, transport);
    return { limit, price, budget, send };
  }
  const SMS = channel('SMS'),
    EMAIL = channel('EMAIL');
  const ttl = setting(env, 'CAS_OTP_TTL_SECONDS', 300);
  if (ttl > 3600) throw new Error('Invalid CAS_OTP_TTL_SECONDS');
  return {
    SMS,
    EMAIL,
    simulated,
    inboxEnabled,
    smsLogin: flag(env, 'CAS_SMS_LOGIN_ENABLED', true) && !!SMS,
    ttl,
    attempts: setting(env, 'CAS_OTP_ATTEMPTS', 5),
    resend: setting(env, 'CAS_OTP_RESEND_SECONDS', 60),
    source: setting(env, 'CAS_OTP_SOURCE_LIMIT', 60),
    account: setting(env, 'CAS_OTP_ACCOUNT_LIMIT', 12),
    contact: setting(env, 'CAS_OTP_CONTACT_LIMIT', 10),
  };
}
export type VerificationConfig = ReturnType<typeof verificationConfig>;
export type Owner = { id: string; securityVersion: number };

function proof(
  tenantId: string,
  contactHash: string,
  purpose: VerificationPurpose,
  subject: string,
  owner: Owner | null,
  nonce: string,
  code: string,
) {
  return createHmac('sha256', process.env.CAS_VERIFICATION_SECRET || devKey)
    .update(
      JSON.stringify([
        'code',
        tenantId,
        contactHash,
        purpose,
        subject,
        owner?.id,
        owner?.securityVersion,
        nonce,
        code,
      ]),
    )
    .digest('hex');
}
export async function accountForContact(tx: Tx, tenantId: string, contactHash: string) {
  const identity = await tx.accountIdentity.findUnique({
    where: { tenantId_contactHash: { tenantId, contactHash } },
    select: { account: { select: { id: true, userId: true, securityVersion: true } } },
  });
  return identity?.account ?? null;
}

export async function challenge(
  db: PrismaClient,
  config: VerificationConfig,
  tenantId: string,
  contact: Contact,
  purpose: VerificationPurpose,
  source: string,
  actor?: Owner,
) {
  const channel = contact.channel;
  if (purpose === 'LOGIN') {
    if (channel !== 'SMS' || actor) throw new ApiError(400, 'INVALID_CONTACT');
    if (!config.smsLogin) throw new ApiError(503, 'CHANNEL_DISABLED');
  }
  const route = config[channel];
  if (!route) throw new ApiError(503, 'CHANNEL_DISABLED');
  if (config.inboxEnabled && !loopback.has(source)) throw new ApiError(403, 'FORBIDDEN');
  const now = Date.now();
  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
  const key = { tenantId, channel, day, simulated: config.simulated };
  const where = { tenantId_channel_day_simulated: key };
  const contactHash = lookup(contact.address);
  const owner =
    purpose === 'LOGIN'
      ? await db.account.findFirst({
          where: {
            tenantId,
            user: { status: 'ACTIVE', role: 'STUDENT' },
            identities: { some: { tenantId, channel: 'SMS', contactHash } },
          },
          select: { id: true, securityVersion: true },
        })
      : (actor ?? (await accountForContact(db, tenantId, contactHash)));
  const subject = actor?.id ?? '';
  const scope = { tenantId, contactHash, purpose, subject };
  const nonce = randomUUID();
  let code = randomInt(0, 1000000).toString().padStart(6, '0');
  const expiresAt = new Date(now + config.ttl * 1000);
  const payload = {
    nonce,
    digest: proof(tenantId, contactHash, purpose, subject, owner, nonce, code),
    expiresAt,
    attempts: 0,
    consumedAt: null,
    sent: false,
  };
  const deliver = await db.$transaction(async (tx) => {
    await admit(tx, tenantId, 'otp-source:' + lookup(source), 3600, config.source);
    await admit(tx, tenantId, 'otp-contact:' + contactHash, 3600, config.contact);
    await admit(tx, tenantId, 'otp-owner:' + (owner?.id ?? contactHash), 3600, config.account);
    await admit(tx, tenantId, 'otp-cooldown:' + contactHash + ':' + purpose, config.resend, 1);
    // Unknown / disabled phones receive the same public acknowledgment and
    // cooldown. No billable request or usable proof is created for them.
    if (purpose === 'LOGIN' && !owner) return false;
    await tx.verificationStat.upsert({
      where,
      create: key,
      update: { requested: { increment: 0 } },
    });
    const allowed = await tx.verificationStat.updateMany({
      where: {
        ...key,
        requested: { lt: route.limit },
        costMicros: { lte: BigInt(route.budget) - BigInt(route.price) },
      },
      data: { requested: { increment: 1 }, costMicros: { increment: route.price } },
    });
    if (!allowed.count) {
      // The public login challenge must not disclose whether this number is bound.
      if (purpose === 'LOGIN') return false;
      throw new ApiError(429, 'RATE_LIMITED');
    }
    const challengeKey = { tenantId_contactHash_purpose_subject: scope };
    const prior = await tx.verificationChallenge.findUnique({ where: challengeKey });
    // Even a coincidental draw of the same six digits must not revive the previous proof.
    if (
      prior &&
      prior.digest === proof(tenantId, contactHash, purpose, subject, owner, prior.nonce, code)
    ) {
      code = String((Number(code) + randomInt(1, 1000000)) % 1000000).padStart(6, '0');
      payload.digest = proof(tenantId, contactHash, purpose, subject, owner, nonce, code);
    }
    await tx.verificationChallenge.upsert({
      where: challengeKey,
      create: { ...scope, ...payload },
      update: payload,
    });
    return true;
  });
  if (!deliver) return { sent: true as const };
  const outcome = await route.send({
    channel,
    purpose,
    to: contact.address,
    code,
    ttlSeconds: config.ttl,
    requestId: nonce,
  });
  const active = await db.$transaction(async (tx) => {
    await tx.verificationStat.update({ where, data: { [outcome]: { increment: 1 } } });
    if (outcome !== 'sent') return false;
    const current = await tx.verificationChallenge.updateMany({
      where: { ...scope, nonce },
      data: { sent: true },
    });
    return !!current.count;
  });
  if (outcome !== 'sent' && purpose !== 'LOGIN') throw new ApiError(503, 'DELIVERY_UNAVAILABLE');
  if (active && config.inboxEnabled && canReadInbox() && loopback.has(source)) {
    const k = inboxKey(contact.address, purpose);
    const message = { code, expires: expiresAt.getTime() };
    inbox.set(k, message);
    setTimeout(() => {
      if (inbox.get(k) === message) inbox.delete(k);
    }, config.ttl * 1000).unref();
  }
  return { sent: true as const };
}

// Call inside the credential transaction. Invalid attempts must commit as well.
export async function consumeCode(
  tx: Tx,
  config: VerificationConfig,
  tenantId: string,
  contact: Contact,
  purpose: VerificationPurpose,
  code: string,
  owner: Owner | null,
) {
  const contactHash = lookup(contact.address);
  const subject =
    purpose === 'REGISTER' || purpose === 'RESET' || purpose === 'LOGIN' ? '' : owner!.id;
  const [row] = await tx.$queryRaw<{ nonce: string; digest: string }[]>`
   SELECT nonce,digest FROM "VerificationChallenge" WHERE "tenantId"=${tenantId}
   AND "contactHash"=${contactHash} AND purpose=${purpose} AND subject=${subject}
   AND sent AND "consumedAt" IS NULL AND attempts<${config.attempts}
   AND "expiresAt">timezone('UTC',clock_timestamp()) FOR UPDATE`;
  if (!row) return false;
  const valid = timingSafeEqual(
    Buffer.from(row.digest),
    Buffer.from(proof(tenantId, contactHash, purpose, subject, owner, row.nonce, code)),
  );
  const change = await tx.verificationChallenge.updateMany({
    where: {
      tenantId,
      contactHash,
      purpose,
      subject,
      nonce: row.nonce,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: valid ? { consumedAt: new Date() } : { attempts: { increment: 1 } },
  });
  return valid && change.count === 1;
}
