import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import {
  takeTestCode,
  challenge,
  verificationConfig,
} from '../src/modules/auth-edu/verification.js';
import { lookup, requireContact } from '../src/modules/auth-edu/auth-security.js';
import { createTestDatabase } from './database.js';
import { school, type School } from './ledger-fixture.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let s: School;
const password = 'synthetic-first-password';
const send = (path: string, payload: object, cookie = '') =>
  app.inject({ url: '/api/v1/' + path, method: 'POST', headers: { cookie }, payload });
const request = (contact: string, purpose: 'REGISTER' | 'RESET' | 'LOGIN' = 'LOGIN') =>
  send('auth/challenges', { contact, purpose });
const verify = (contact: string, code: string) => send('auth/login-code', { contact, code });
const login = (account: string, secret = password) =>
  send('auth/login', { account, password: secret });
const session = (response: { headers: Record<string, unknown> }) =>
  String(response.headers['set-cookie']).split(';')[0]!;
async function otp(contact: string, purpose: 'REGISTER' | 'RESET' | 'LOGIN' = 'LOGIN') {
  expect((await request(contact, purpose)).statusCode).toBe(200);
  const code = takeTestCode(contact, purpose);
  if (!code) throw Error('No test delivery');
  return code;
}
async function register(contact: string) {
  const result = await send('auth/register', {
    contact,
    code: await otp(contact, 'REGISTER'),
    password,
    confirmPassword: password,
  });
  expect(result.statusCode).toBe(200);
  return { cookie: session(result), userId: result.json().user.userId as string };
}
async function resend(contact: string) {
  await database.db.securityBucket.updateMany({
    where: {
      tenantId: s.tenantId,
      bucket: 'otp-cooldown:' + lookup(requireContact(contact).address) + ':LOGIN',
    },
    data: { windowStart: new Date(0) },
  });
}
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  s = await school(database.db, 'R1LOGIN', 0);
  vi.stubEnv('CAS_TENANT_CODE', 'R1LOGIN');
  vi.stubEnv('CAS_TEST_INBOX', '1');
  vi.stubEnv('CAS_VERIFICATION_MODE', 'mock');
  vi.stubEnv('CAS_SMS_LOGIN_ENABLED', '1');
  app = await buildApp({ db: database.db });
}, 120000);
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  vi.unstubAllEnvs();
}, 30000);

it('uses one verified roster identity, one wallet and only the personal password across all student login methods', async () => {
  const { db } = database;
  const studentNumber = 'S-24001',
    name = 'Synthetic',
    contact = '13800007001';
  const space = await send(
    'spaces',
    { name: 'Fixture', semesterId: s.semesterId, type: 'COURSE' },
    s.teacher.cookie,
  );
  expect(space.statusCode).toBe(200);
  expect(
    (
      await send(
        'spaces/' + space.json().id + '/roster/import',
        { rows: [{ studentNumber, name }] },
        s.teacher.cookie,
      )
    ).statusCode,
  ).toBe(200);
  const roster = await db.user.findUniqueOrThrow({
    where: { tenantId_account: { tenantId: s.tenantId, account: studentNumber } },
  });
  const fresh = await register(contact);
  const before = await otp(contact);
  expect(
    (await send('student/identity', { studentNumber, name }, fresh.cookie)).json().status,
  ).toBe('PENDING');
  expect((await login(studentNumber)).statusCode).toBe(401);
  const claim = await db.identityClaim.findFirstOrThrow({
    where: { tenantId: s.tenantId, userId: fresh.userId },
  });
  expect(
    (
      await send(
        'identity-claims/' + claim.id + '/decide',
        { approve: true, reason: 'Identity checked' },
        s.admin.cookie,
      )
    ).statusCode,
  ).toBe(200);
  expect((await verify(contact, before)).statusCode).toBe(400);
  await db.user.update({
    where: { id: roster.id },
    data: { passwordHash: await hashPassword('retired-password') },
  });
  expect((await login(studentNumber, 'retired-password')).statusCode).toBe(401);
  await resend(contact);
  for (const r of [
    await login(studentNumber),
    await login(contact),
    await verify('+86 ' + contact, await otp(contact)),
  ]) {
    expect(r.statusCode).toBe(200);
    expect(r.json().user).toMatchObject({
      userId: roster.id,
      account: studentNumber,
      role: 'STUDENT',
    });
    expect(
      (
        await app.inject({
          url: '/api/v1/spaces/' + space.json().id,
          headers: { cookie: session(r) },
        })
      ).statusCode,
    ).toBe(200);
  }
  expect(await db.memberWallet.count({ where: { tenantId: s.tenantId, userId: roster.id } })).toBe(
    1,
  );
  expect(await db.account.count({ where: { tenantId: s.tenantId, userId: roster.id } })).toBe(1);
  expect(await db.account.count({ where: { tenantId: s.tenantId, userId: fresh.userId } })).toBe(0);
}, 30000);

it('keeps employee password login and forbids a registration from impersonating staff', async () => {
  await database.db.user.update({
    where: { id: s.teacher.userId },
    data: { account: 'T-1000', passwordHash: await hashPassword(password) },
  });
  expect((await login('T-1000')).json().user).toMatchObject({
    userId: s.teacher.userId,
    role: 'TEACHER',
  });
  expect(
    (await send('auth/login-code', { contact: '13800007002', code: '111111', role: 'TEACHER' }))
      .statusCode,
  ).toBe(400);
  expect((await request('anonymous@example.test')).statusCode).toBe(400);
});

it('matches public responses for unknown, disabled and active phones and denies codes from before disablement', async () => {
  const unknown = '13800007002',
    contact = '13800007003';
  const me = await register(contact);
  const code = await otp(contact);
  const status = (disabled: boolean) =>
    send('accounts/' + me.userId + '/status', { disabled, reason: 'Test status' }, s.admin.cookie);
  expect((await status(true)).statusCode).toBe(200);
  expect((await verify(contact, code)).json()).toEqual({ code: 'INVALID_VERIFICATION' });
  await resend(contact);
  for (const mobile of [unknown, contact]) {
    const result = await request(mobile);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ sent: true });
    expect(takeTestCode(mobile, 'LOGIN')).toBeUndefined();
    expect((await request(mobile)).statusCode).toBe(429);
    expect((await verify(mobile, '000000')).json()).toEqual({ code: 'INVALID_VERIFICATION' });
  }
  expect((await status(false)).statusCode).toBe(200);
  expect((await verify(contact, code)).statusCode).toBe(400);
  expect(
    (await app.inject({ url: '/api/v1/auth/me', headers: { cookie: me.cookie } })).statusCode,
  ).toBe(401);
});

it('separates login and reset codes, enforces expiry and attempts, and accepts a single concurrent use', async () => {
  const contact = '13800007004';
  const me = await register(contact);
  const reset = await otp(contact, 'RESET');
  expect((await verify(contact, reset)).statusCode).toBe(400);
  const valid = await otp(contact);
  const attempts = await Promise.all([verify(contact, valid), verify(contact, valid)]);
  expect(attempts.map((x) => x.statusCode).sort()).toEqual([200, 400]);
  expect((await verify(contact, valid)).statusCode).toBe(400);
  expect(
    await database.db.session.count({ where: { tenantId: s.tenantId, userId: me.userId } }),
  ).toBe(2);
  await resend(contact);
  const expired = await otp(contact);
  await database.db.verificationChallenge.updateMany({
    where: {
      tenantId: s.tenantId,
      purpose: 'LOGIN',
      contactHash: lookup(requireContact(contact).address),
    },
    data: { expiresAt: new Date(0) },
  });
  expect((await verify(contact, expired)).statusCode).toBe(400);
  await resend(contact);
  const code = await otp(contact);
  const wrong = code === '111111' ? '111112' : '111111';
  for (let n = 0; n < 5; n++) expect((await verify(contact, wrong)).statusCode).toBe(400);
  expect((await verify(contact, code)).statusCode).toBe(400);
  expect(
    await database.db.session.count({ where: { tenantId: s.tenantId, userId: me.userId } }),
  ).toBe(2);
});

it('keeps the public login acknowledgment uniform on a channel budget stop and a delivery error', async () => {
  const phone = '13900008042',
    other = '13900008043';
  await register(phone);
  const config = verificationConfig(process.env);
  let sent = 0;
  config.SMS!.send = async () => {
    sent++;
    return 'providerErrors';
  };
  for (const limit of [0, 10000]) {
    config.SMS!.limit = limit;
    for (const contact of [phone, other]) {
      await resend(contact);
      expect(
        await challenge(
          database.db,
          config,
          s.tenantId,
          requireContact(contact),
          'LOGIN',
          '127.0.0.1',
        ),
      ).toEqual({ sent: true });
      expect(takeTestCode(contact, 'LOGIN')).toBeUndefined();
    }
    expect(sent).toBe(limit ? 1 : 0);
  }
  expect((await verify(phone, '000000')).statusCode).toBe(400);
}, 30000);
