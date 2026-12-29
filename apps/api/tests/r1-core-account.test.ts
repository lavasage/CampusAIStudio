import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import type { VerificationPurpose } from '@campus-ai/shared';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import {
  takeTestCode,
  challenge,
  verificationConfig,
} from '../src/modules/auth-edu/verification.js';
import { configuredTenant, lookup, requireContact } from '../src/modules/auth-edu/auth-security.js';
import { createTestDatabase } from './database.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let tenantId: string;
const password = 'synthetic-password-1';
const base = '/api/v1/auth/';
const email = ' Blue.Sky@EXAMPLE.TEST ';
const phone = '13800001111';
const mobile = '13900002222';
const cookie = (response: { headers: Record<string, unknown> }) =>
  String(response.headers['set-cookie']).split(';')[0]!;
const post = (name: string, payload: object, session = '', remoteAddress = '127.0.0.1') =>
  app.inject({
    method: 'POST',
    url: base + name,
    payload,
    remoteAddress,
    headers: { cookie: session },
  });
const get = (name: string, session: string) =>
  app.inject({ method: 'GET', url: base + name, headers: { cookie: session } });
const login = (account: string, secret = password) => post('login', { account, password: secret });
const credentials = (contact: string, code: string, secret = password) => ({
  contact,
  code,
  password: secret,
  confirmPassword: secret,
});
const otp = async (contact: string, purpose: VerificationPurpose, session = '') => {
  const response = await post('challenges', { contact, purpose }, session);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ sent: true });
  const value = takeTestCode(contact, purpose);
  if (!value || !/^\d{6}$/.test(value)) throw new Error('Missing test delivery');
  expect(takeTestCode(contact, purpose)).toBeUndefined();
  return value;
};
const wrong = (value: string) => String((Number(value) + 1) % 1000000).padStart(6, '0');
const clearCooldown = async (contact: string, purpose: VerificationPurpose) => {
  const id = lookup(requireContact(contact).address);
  await database.db.securityBucket.updateMany({
    where: { tenantId, bucket: 'otp-cooldown:' + id + ':' + purpose },
    data: { windowStart: new Date(0) },
  });
};

beforeAll(async () => {
  database = await createTestDatabase('wp3');
  const { db } = database;
  vi.stubEnv('CAS_TENANT_CODE', 'R1AUTH');
  vi.stubEnv('CAS_VERIFICATION_MODE', 'mock');
  vi.stubEnv('CAS_TEST_INBOX', '1');
  vi.stubEnv('CAS_LOGIN_LIMIT', '4');
  const tenant = await db.tenant.create({ data: { code: 'R1AUTH', name: 'Synthetic college' } });
  tenantId = tenant.id;
  const other = await db.tenant.create({ data: { code: 'OTHER', name: 'Other college' } });
  const passwordHash = await hashPassword(password);
  await db.user.createMany({
    data: [
      { tenantId, account: 'employee', displayName: 'Employee', role: 'TEACHER', passwordHash },
      { tenantId, account: 'legacy', displayName: 'Legacy', role: 'STUDENT', passwordHash },
      {
        tenantId: other.id,
        account: 'operator',
        displayName: 'Other',
        role: 'PLATFORM_OPS',
        passwordHash,
      },
    ],
  });
  app = await buildApp({ db });
}, 120_000);
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  vi.unstubAllEnvs();
});

it('accepts only the deployed school, and never accepts an ops, teacher or student role in public registration', async () => {
  const doc = (await app.inject({ url: '/openapi.json' })).json();
  for (const path of ['/api/v1/auth/login', '/api/v1/ops/auth/login']) {
    expect(
      doc.paths[path].post.requestBody.content['application/json'].schema.required.sort(),
    ).toEqual(['account', 'password']);
    for (const extra of [{ tenantCode: 'OTHER' }, { tenantId }]) {
      const result = await app.inject({
        method: 'POST',
        url: path,
        payload: { account: 'operator', password, ...extra },
      });
      expect(result.statusCode).toBe(400);
    }
  }
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/ops/auth/login',
        payload: { account: 'operator', password },
      })
    ).statusCode,
  ).toBe(401);
  for (const role of ['PLATFORM_OPS', 'SCHOOL_ADMIN', 'TEACHER', 'TA', 'STUDENT']) {
    expect((await post('register', { ...credentials(email, '123456'), role })).statusCode).toBe(
      400,
    );
  }
  expect((await login('legacy')).statusCode).toBe(401);
  const employee = await login('employee');
  expect(employee.statusCode).toBe(200);
  expect(
    (await post('challenges', { contact: email, purpose: 'CHANGE_PASSWORD' }, cookie(employee)))
      .statusCode,
  ).toBe(403);
  expect((await post('challenges', { contact: 'employee', purpose: 'RESET' })).statusCode).toBe(
    400,
  );
  expect(
    (await post('challenges', { contact: email, purpose: 'REGISTER' }, '', '192.0.2.1')).statusCode,
  ).toBe(403);
  expect(takeTestCode(email, 'REGISTER')).toBeUndefined();
  expect((await app.inject({ url: base + 'inbox' })).statusCode).toBe(404);
  expect(() => configuredTenant({ NODE_ENV: 'production' })).toThrow('CAS_TENANT_CODE');
  expect(() => configuredTenant({ NODE_ENV: 'test', CAS_TENANT_CODE: ' ' })).toThrow(
    'CAS_TENANT_CODE',
  );
});

it('creates one student under concurrent registration, normalizes email and never links a wallet or legacy password', async () => {
  const { db } = database;
  const code = await otp(email, 'REGISTER');
  const body = credentials(email.trim().toLowerCase(), code);
  expect((await post('register', { ...body, confirmPassword: password + 'x' })).statusCode).toBe(
    400,
  );
  expect((await post('register', { ...body, tenantCode: 'R1AUTH' })).statusCode).toBe(400);
  const results = await Promise.all([post('register', body), post('register', body)]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  const registered = results.find((r) => r.statusCode === 200)!;
  const { user } = registered.json();
  expect(user.role).toBe('STUDENT');
  expect(user.account.startsWith('~pending:')).toBe(true);
  expect(await db.account.count({ where: { tenantId } })).toBe(1);
  expect(await db.memberWallet.count({ where: { tenantId } })).toBe(0);
  expect(await db.spaceMember.count({ where: { tenantId } })).toBe(0);
  expect((await post('register', body)).statusCode).toBe(400);
  await clearCooldown(email, 'REGISTER');
  const retry = await otp(email, 'REGISTER');
  expect((await post('register', credentials(email, retry, password + 'x'))).statusCode).toBe(400);
  expect((await login(email)).statusCode).toBe(200);
  const active = cookie(registered);
  expect((await get('security', active)).json()).toEqual({
    contacts: [{ channel: 'EMAIL', masked: 'b***@example.test' }],
    channels: { sms: true, email: true },
    simulated: true,
  });
  const legacyHash = await hashPassword('synthetic-old-password');
  await db.user.update({
    where: { id: user.userId },
    data: { account: 'S-R1', passwordHash: legacyHash },
  });
  vi.stubEnv('CAS_DEMO_ACCOUNTS', '1');
  expect((await login('S-R1', 'synthetic-old-password')).statusCode).toBe(401);
  vi.stubEnv('CAS_DEMO_ACCOUNTS', '0');
  const renewal = await post('renew', {}, active);
  expect(renewal.statusCode).toBe(200);
  expect(renewal.headers['set-cookie']).toBeTruthy();
  await db.user.update({ where: { id: user.userId }, data: { status: 'DISABLED' } });
  expect((await get('me', active)).statusCode).toBe(403);
  expect((await login(email)).statusCode).toBe(403);
  await db.user.update({ where: { id: user.userId }, data: { status: 'ACTIVE' } });
  vi.stubEnv('CAS_TENANT_CODE', 'OTHER');
  try {
    expect((await get('me', active)).statusCode).toBe(401);
  } finally {
    vi.stubEnv('CAS_TENANT_CODE', 'R1AUTH');
  }
  expect((await get('me', active)).json().user.account).toBe('S-R1');
  const audit = await db.auditLog.findMany({ where: { tenantId } });
  expect(audit.some((a) => a.action === 'ACCOUNT_REGISTERED')).toBe(true);
  const persisted = JSON.stringify(
    [audit, await db.verificationChallenge.findMany(), await db.accountIdentity.findMany()],
    (_key, value) => (typeof value === 'bigint' ? value.toString() : value),
  );
  expect(
    persisted.includes(email.trim().toLowerCase()) || persisted.includes('"' + code + '"'),
  ).toBe(false);
}, 20_000);

it('verifies alternate phone, requires both proofs to change it and rejects old sessions after password change and reset', async () => {
  const contact = 'links@example.test';
  const result = await post('register', credentials(contact, await otp(contact, 'REGISTER')));
  expect(result.statusCode).toBe(200);
  const session = cookie(result);
  const addition = await otp(phone, 'ADD_CONTACT', session);
  expect(
    (await post('contacts', { contact: '+86 138-0000-1111', code: addition }, session)).statusCode,
  ).toBe(200);
  const alternate = await login(phone);
  expect(alternate.statusCode).toBe(200);
  expect(alternate.json()).toEqual(result.json());
  const oldCode = await otp(phone, 'CHANGE_OLD', session);
  const code = await otp(mobile, 'CHANGE_NEW', session);
  expect((await post('contacts', { contact: mobile, code }, session)).statusCode).toBe(400);
  const replace = { contact: mobile, code, oldContact: phone, oldCode };
  expect(
    (await post('contacts', { ...replace, oldCode: wrong(oldCode) }, session)).statusCode,
  ).toBe(400);
  expect((await post('contacts', replace, session)).statusCode).toBe(200);
  expect((await login(phone)).statusCode).toBe(401);
  expect((await login('0086' + mobile)).statusCode).toBe(200);
  const change = await otp(mobile, 'CHANGE_PASSWORD', session);
  const stale = await otp(contact, 'RESET');
  const next = password + '-changed';
  expect((await post('password', credentials(mobile, change, next), session)).statusCode).toBe(200);
  for (const old of [session, cookie(alternate)])
    expect((await get('me', old)).statusCode).toBe(401);
  expect((await post('reset', credentials(contact, stale))).statusCode).toBe(400);
  const active = await login(mobile, next);
  expect(active.statusCode).toBe(200);
  await clearCooldown(contact, 'RESET');
  const reset = credentials(contact, await otp(contact, 'RESET'), password + '-reset');
  const resets = await Promise.all([post('reset', reset), post('reset', reset)]);
  expect(resets.map((r) => r.statusCode).sort()).toEqual([200, 400]);
  expect((await get('me', cookie(active))).statusCode).toBe(401);
  expect((await login(contact, next)).statusCode).toBe(401);
  expect((await login(mobile, password + '-reset')).statusCode).toBe(200);
}, 20_000);

it('guards purpose, contact, expiry, attempts, resend and login limits', async () => {
  const contact = '13700003333';
  const first = await otp(contact, 'REGISTER');
  expect((await post('challenges', { contact, purpose: 'REGISTER' })).statusCode).toBe(429);
  expect((await post('reset', credentials(contact, first))).statusCode).toBe(400);
  expect((await post('register', credentials('13700004444', first))).statusCode).toBe(400);
  await clearCooldown(contact, 'REGISTER');
  const second = await otp(contact, 'REGISTER');
  expect(first === second).toBe(false);

  expect((await post('register', credentials(contact, first))).statusCode).toBe(400);
  const scope = {
    tenantId,
    contactHash: lookup(requireContact(contact).address),
    purpose: 'REGISTER',
  };
  await database.db.verificationChallenge.updateMany({
    where: scope,
    data: { expiresAt: new Date(0) },
  });
  expect((await post('register', credentials(contact, second))).statusCode).toBe(400);
  await clearCooldown(contact, 'REGISTER');
  const third = await otp(contact, 'REGISTER');
  for (let i = 0; i < 5; i++)
    expect((await post('register', credentials(contact, wrong(third)))).statusCode).toBe(400);
  expect((await post('register', credentials(contact, third))).statusCode).toBe(400);
  await clearCooldown(contact, 'REGISTER');
  const final = await otp(contact, 'REGISTER');
  const created = await post('register', credentials(contact, final));
  expect(created.statusCode).toBe(200);
  for (let i = 0; i < 4; i++) expect((await login(contact, 'bad')).statusCode).toBe(401);
  expect((await login(contact)).statusCode).toBe(429);
  expect(
    (await post('reset', credentials(contact, await otp(contact, 'RESET'), password + '2')))
      .statusCode,
  ).toBe(200);
  expect((await get('me', cookie(created))).statusCode).toBe(401);
  const session = cookie(await login(contact, password + '2'));
  const backup = 'backup@example.test';
  expect(
    (
      await post(
        'contacts',
        { contact: backup, code: await otp(backup, 'ADD_CONTACT', session) },
        session,
      )
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await post(
        'password',
        credentials(backup, await otp(backup, 'CHANGE_PASSWORD', session)),
        session,
      )
    ).statusCode,
  ).toBe(200);
  expect((await login(backup)).statusCode).toBe(200);
}, 20_000);

it('reserves daily channel count and cost before sending; disabled channels and mock production are rejected', async () => {
  const config = verificationConfig({
    CAS_VERIFICATION_MODE: 'mock',
    CAS_SMS_DAILY_LIMIT: '10',
    CAS_SMS_UNIT_MICROS: '7',
    CAS_SMS_DAILY_BUDGET_MICROS: '7',
    CAS_EMAIL_ENABLED: '0',
  });
  const fake = await database.db.tenant.create({ data: { code: randomUUID(), name: 'Quota' } });
  const send = (input: string) =>
    challenge(database.db, config, fake.id, requireContact(input), 'REGISTER', '127.0.0.1');
  const attempts = await Promise.allSettled([send('13500003333'), send('13500004444')]);
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.find((x) => x.status === 'rejected')).toMatchObject({ reason: { status: 429 } });
  await expect(send('off@example.test')).rejects.toMatchObject({ status: 503 });
  expect(
    await database.db.verificationStat.findMany({ where: { tenantId: fake.id } }),
  ).toMatchObject([{ requested: 1, sent: 1, costMicros: 7n, simulated: true }]);
  expect(() =>
    verificationConfig({ NODE_ENV: 'production', CAS_VERIFICATION_MODE: 'mock' }),
  ).toThrow();
  expect(() => verificationConfig({ NODE_ENV: 'production', CAS_TEST_INBOX: '1' })).toThrow();
  expect(() => verificationConfig({ NODE_ENV: 'production' })).toThrow('SECRET');
});

it('uses an injected HTTPS relay transport only and records provider timeouts, rate limits, rejections and acknowledgments', async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ sent: true }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ sent: false }))
    .mockImplementationOnce(
      async (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(new Error('timeout'))),
        ),
    );
  const config = verificationConfig(
    {
      CAS_VERIFICATION_MODE: 'http',
      CAS_VERIFICATION_SECRET: randomUUID(),
      CAS_EMAIL_ENABLED: '1',
      CAS_EMAIL_URL: 'https://relay.example.test',
      CAS_EMAIL_TOKEN: randomUUID(),
      CAS_EMAIL_TEMPLATE: 'sign-in',
      CAS_EMAIL_UNIT_MICROS: '1',
      CAS_EMAIL_DAILY_LIMIT: '4',
      CAS_EMAIL_DAILY_BUDGET_MICROS: '30',
      CAS_VERIFICATION_TIMEOUT_MS: '20',
    },
    transport,
  );
  const send = (n: number) =>
    challenge(
      database.db,
      config,
      tenantId,
      requireContact('relay' + n + '@example.test'),
      'REGISTER',
      '127.0.0.1',
    );
  expect(await send(1)).toEqual({ sent: true });
  for (const i of [2, 3, 4])
    await expect(send(i)).rejects.toMatchObject({ code: 'DELIVERY_UNAVAILABLE' });
  await expect(send(5)).rejects.toMatchObject({ status: 429 });
  expect(transport.mock.calls.length).toBe(4);
  expect(
    await database.db.verificationStat.findMany({ where: { tenantId, simulated: false } }),
  ).toMatchObject([
    {
      channel: 'EMAIL',
      requested: 4,
      sent: 1,
      throttled: 1,
      timeouts: 1,
      providerErrors: 1,
      costMicros: 4n,
    },
  ]);
  expect(takeTestCode('relay1@example.test', 'REGISTER')).toBeUndefined();
});

it('refuses tenant overrides in query strings and headers even on valid staff requests', async () => {
  const credentials = { account: 'employee', password };
  const before = await database.db.session.count();
  expect((await post('login?tenantCode=OTHER', credentials)).statusCode).toBe(400);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: base + 'login',
        headers: { 'x-tenant-id': tenantId },
        payload: credentials,
      })
    ).statusCode,
  ).toBe(400);
  expect(await database.db.session.count()).toBe(before);
});

it('follows an approved transfer to a legacy roster identity and never enables its former password', async () => {
  const contact = 'moved@example.test';
  const r = await post('register', credentials(contact, await otp(contact, 'REGISTER')));
  expect(r.statusCode).toBe(200);
  const session = cookie(r);
  const original = r.json().user.userId;
  const { db } = database;
  const previous = await db.user.findUniqueOrThrow({
    where: { tenantId_account: { tenantId, account: 'legacy' } },
  });
  const token = await otp(contact, 'RESET');
  await db.$transaction(async (tx) => {
    await tx.account.update({
      where: { tenantId_userId: { tenantId, userId: original } },
      data: { userId: previous.id, securityVersion: { increment: 1 } },
    });
    await tx.session.updateMany({
      where: { tenantId, userId: original },
      data: { userId: previous.id },
    });
    await tx.user.update({ where: { id: original }, data: { status: 'DISABLED' } });
  });
  expect((await get('me', session)).json().user.userId).toBe(previous.id);
  expect((await login(contact)).json().user.userId).toBe(previous.id);
  expect((await post('reset', credentials(contact, token, password + '-blocked'))).statusCode).toBe(
    400,
  );
  vi.stubEnv('CAS_DEMO_ACCOUNTS', '1');
  try {
    expect((await login('legacy')).statusCode).toBe(401);
  } finally {
    vi.stubEnv('CAS_DEMO_ACCOUNTS', '0');
  }
  expect(
    (await db.user.findUniqueOrThrow({ where: { id: previous.id } })).passwordHash ===
      previous.passwordHash,
  ).toBe(true);
}, 20_000);

it('independently throttles origin, normalized target and authenticated account before delivery', async () => {
  const config = verificationConfig({
    CAS_VERIFICATION_MODE: 'mock',
    CAS_OTP_SOURCE_LIMIT: '1',
    CAS_OTP_CONTACT_LIMIT: '1',
    CAS_OTP_ACCOUNT_LIMIT: '1',
  });
  const fake = await database.db.tenant.create({ data: { code: randomUUID(), name: 'Caps' } });
  const send = (address: string, ip: string, id: string) =>
    challenge(database.db, config, fake.id, requireContact(address), 'ADD_CONTACT', ip, {
      id,
      securityVersion: 0,
    });
  expect(await send('13300001111', '127.0.0.1', 'user-a')).toEqual({ sent: true });
  await expect(send('other@example.test', '127.0.0.1', 'user-b')).rejects.toMatchObject({
    status: 429,
  });
  await expect(send('+86 133-0000-1111', '127.0.0.2', 'user-b')).rejects.toMatchObject({
    status: 429,
  });
  await expect(send('third@example.test', '127.0.0.3', 'user-a')).rejects.toMatchObject({
    status: 429,
  });
  expect(await send('other@example.test', '127.0.0.2', 'user-b')).toEqual({ sent: true });
  expect(await database.db.verificationChallenge.count({ where: { tenantId: fake.id } })).toBe(2);
});

it('only marks SMS from a positively acknowledged relay and keeps it outside the test inbox', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ sent: true }));
  const config = verificationConfig(
    {
      CAS_VERIFICATION_MODE: 'http',
      CAS_VERIFICATION_SECRET: randomUUID(),
      CAS_SMS_ENABLED: '1',
      CAS_SMS_URL: 'https://relay.example.test',
      CAS_SMS_TOKEN: randomUUID(),
      CAS_SMS_TEMPLATE: 'enroll',
      CAS_SMS_DAILY_LIMIT: '2',
      CAS_SMS_UNIT_MICROS: '2',
      CAS_SMS_DAILY_BUDGET_MICROS: '8',
    },
    transport,
  );
  expect(config.EMAIL).toBeNull();
  const address = '13600001111';
  await challenge(database.db, config, tenantId, requireContact(address), 'REGISTER', '127.0.0.1');
  expect(transport.mock.calls.length).toBe(1);
  const message = JSON.parse(String(transport.mock.calls[0]![1]!.body));
  expect(
    message.channel === 'SMS' && message.template === 'enroll' && message.to === '+86' + address,
  ).toBe(true);
  expect(takeTestCode(address, 'REGISTER') === undefined).toBe(true);
});
