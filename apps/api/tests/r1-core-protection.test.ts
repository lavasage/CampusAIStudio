import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { takeTestCode } from '../src/modules/auth-edu/verification.js';
import { createTestDatabase } from './database.js';
import { school } from './fixtures.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let campus: Awaited<ReturnType<typeof school>>;
let directory: string;
const password = 'synthetic-password-1';
const auth = '/api/v1/auth/';
const login = (account: string, secret: string, remoteAddress: string) =>
  app.inject({
    method: 'POST',
    url: auth + 'login',
    remoteAddress,
    payload: { account, password: secret },
  });
const register = async (contact: string) => {
  const challenge = await app.inject({
    method: 'POST',
    url: auth + 'challenges',
    payload: { contact, purpose: 'REGISTER' },
  });
  expect(challenge.statusCode).toBe(200);
  const code = takeTestCode(contact, 'REGISTER');
  const result = await app.inject({
    method: 'POST',
    url: auth + 'register',
    payload: { contact, code, password, confirmPassword: password },
  });
  expect(result.statusCode).toBe(200);
  return {
    userId: result.json().user.userId as string,
    cookie: String(result.headers['set-cookie']).split(';')[0]!,
  };
};
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  const { db } = database;
  directory = await mkdtemp(join(tmpdir(), 'r1-protection-'));
  const storageAdapter = new LocalStorageAdapter({ root: directory });
  campus = await school(db, storageAdapter, 'R1CHECK', await hashPassword(password));
  vi.stubEnv('CAS_TENANT_CODE', campus.code);
  vi.stubEnv('CAS_VERIFICATION_MODE', 'mock');
  vi.stubEnv('CAS_TEST_INBOX', '1');
  vi.stubEnv('CAS_LOGIN_LIMIT', '4');
  vi.stubEnv('CAS_LOGIN_SOURCE_LIMIT', '6');
  app = await buildApp({ db, storageAdapter });
}, 120000);
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('clears the successful account only and retains failures on shared IPs across users', async () => {
  const source = '192.0.2.10',
    other = '192.0.2.11';
  const contact = 'example-one@example.test';
  await register(contact);
  for (let i = 0; i < 3; i++) expect((await login(contact, 'wrong', source)).statusCode).toBe(401);
  expect((await login('teacher', 'wrong', source)).statusCode).toBe(401);
  expect((await login(contact.toUpperCase(), password, source)).statusCode).toBe(200);
  // Two remaining shared-IP slots. Successful attempts do not cost a slot.
  for (let i = 0; i < 2; i++)
    expect((await login('teacher', 'wrong', source)).statusCode).toBe(401);
  expect((await login('admin', password, source)).statusCode).toBe(429);
  expect((await login('teacher', 'wrong', other)).statusCode).toBe(401);
  expect((await login('teacher', password, other)).statusCode).toBe(429);
  const failures = await Promise.all(
    Array.from({ length: 5 }, () => login(contact, 'wrong', other)),
  );
  expect(failures.map((result) => result.statusCode).sort()).toEqual([401, 401, 401, 401, 429]);
  expect((await login(contact, password, '192.0.2.12')).statusCode).toBe(429);
}, 20000);

it('forbids renewal and private routes while disabled, preserving the account', async () => {
  const { db } = database;
  const contact = 'disabled@example.test';
  const { userId, cookie } = await register(contact);
  const where = { tenantId: campus.tenantId, userId };
  const before = await db.session.findFirstOrThrow({ where });
  await db.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
  const renewal = await app.inject({
    method: 'POST',
    url: auth + 'renew',
    payload: {},
    headers: { cookie },
  });
  expect(renewal.statusCode).toBe(403);
  expect(renewal.headers['set-cookie']).toBeUndefined();
  expect(await db.session.findFirstOrThrow({ where })).toEqual(before);
  for (const path of ['me', 'security'])
    expect((await app.inject({ url: auth + path, headers: { cookie } })).statusCode).toBe(403);
  expect((await login(contact, password, '192.0.2.15')).statusCode).toBe(403);
  expect(await db.session.count({ where })).toBe(1);
  expect(await db.account.count({ where })).toBe(1);
});

it('does not give a newly registered student project, run, asset or spending access', async () => {
  const { db } = database;
  const { tenantId, project } = campus;
  const { userId, cookie } = await register('unassigned@example.test');
  const before = await db.space.findUniqueOrThrow({ where: { id: project.id } });
  const { assignmentId } = await db.workflowRun.findUniqueOrThrow({
    where: { id: project.own.run },
  });
  await db.assignment.update({
    where: { id: assignmentId },
    data: { allowedModelIds: ['seedream-5.5'] },
  });
  for (const path of [
    'spaces/' + project.id,
    'workflows/runs/' + project.own.run,
    'assets/' + project.own.asset + '/content',
  ]) {
    const result = await app.inject({ url: '/api/v1/' + path, headers: { cookie } });
    expect(result.statusCode).toBe(403);
    expect(result.json()).toEqual({ code: 'FORBIDDEN' });
  }
  const submitted = await app.inject({
    method: 'POST',
    url: '/api/v1/workflows/runs',
    headers: { cookie, 'idempotency-key': 'project-no-admission' },
    payload: {
      spaceId: project.id,
      assignmentId,
      prompt: 'synthetic coursework',
      steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
    },
  });
  expect(submitted.statusCode, submitted.body).toBe(403);
  expect(await db.space.findUniqueOrThrow({ where: { id: project.id } })).toEqual(before);
  expect(await db.workflowRun.count({ where: { tenantId, studentId: userId } })).toBe(0);
  expect(await db.walletLedgerEntry.count({ where: { tenantId, targetStudent: userId } })).toBe(0);
  expect(await db.memberWallet.count({ where: { tenantId, userId } })).toBe(0);
  expect(await db.spaceMember.count({ where: { tenantId, userId } })).toBe(0);
});
