import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, it, expect } from 'vitest';
import { MODEL_CATALOG } from '@campus-ai/shared';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { createTestDatabase } from './database.js';
import { school } from './fixtures.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let first: Awaited<ReturnType<typeof school>>;
let directory: string;
const password = 'synthetic-password-1';
const url = '/api/v1/ops/metrics';
const login = async (account: string, tenantCode = first.code) => {
  const result = await app.inject({
    url: account === 'ops' ? '/api/v1/ops/auth/login' : '/api/v1/auth/login',
    method: 'POST',
    payload: { account, password, tenantCode },
  });
  expect(result.statusCode).toBe(200);
  return String(result.headers['set-cookie']).split(';')[0]!;
};
const request = (cookie: string, query = '') =>
  app.inject({ url: url + query, headers: { cookie } });
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  const { db } = database;
  directory = await mkdtemp(join(tmpdir(), 'r1-metrics-'));
  const storage = new LocalStorageAdapter({ root: directory });
  const passwordHash = await hashPassword(password);
  first = await school(db, storage, 'PRIVATE_SCHOOL', passwordHash);
  const second = await school(db, storage, 'OTHER_SCHOOL', passwordHash);
  const empty = await db.tenant.create({ data: { code: 'EMPTY', name: 'Empty school' } });
  await db.user.create({
    data: {
      tenantId: empty.id,
      account: 'ops',
      role: 'PLATFORM_OPS',
      displayName: 'Private user',
      passwordHash,
    },
  });
  await db.verificationStat.create({
    data: {
      tenantId: second.tenantId,
      channel: 'SMS',
      day: new Date(Date.now() + 28800000).toISOString().slice(0, 10),
      simulated: false,
      requested: 50,
    },
  });
  app = await buildApp({ db, storageAdapter: storage });
}, 120000);
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
});
it('restricts aggregate metrics to an active operator and refuses tenant selection', async () => {
  expect((await request('')).statusCode).toBe(401);
  for (const account of ['teacher', 'admin', 'ta', 'student'])
    expect((await request(await login(account))).statusCode).toBe(403);
  const cookie = await login('ops');
  expect((await request(cookie, '?tenantCode=OTHER_SCHOOL')).statusCode).toBe(400);
  const result = await request(cookie);
  expect(result.statusCode, result.body).toBe(200);
  expect(result.headers['cache-control']).toContain('no-store');
  expect(result.json().tasks.total).toBe(4);
  expect(result.json().verification).toEqual([]);
});
it('represents missing duration samples and an empty store without disclosing identifiers', async () => {
  const result = await request(await login('ops', 'EMPTY'));
  expect(result.statusCode, result.body).toBe(200);
  expect(result.json()).toEqual({
    tasks: {
      total: 0,
      succeeded: 0,
      failed: 0,
      partial: 0,
      cancelled: 0,
      inFlight: 0,
      unknown: 0,
      feeReview: 0,
      completed: 0,
      averageMs: null,
      p95Ms: null,
    },
    models: [],
    alerts: { open: 0, deadLetters: 0 },
    storage: { count: 0, bytes: '0' },
    verification: [],
  });
});
it('counts workflows once, ignores obsolete attempts, masks unknown models and splits daily simulated and live usage', async () => {
  const { db } = database;
  const { tenantId, course, project } = first;
  const model = MODEL_CATALOG[0]!;
  const start = Date.now() - 50000;
  for (const [work, status, ms, finalized] of [
    [course.own, 'SUCCEEDED', 1000, true],
    [course.peer, 'FAILED', 5001, true],
    [project.own, 'UNKNOWN_TIMEOUT', 30000, false],
    [project.peer, 'TRANSFERRING', 32000, false],
  ] as const) {
    const settlementSubstatus =
      status === 'UNKNOWN_TIMEOUT' ? 'FEE_RECONCILIATION_REQUIRED' : 'NORMAL';
    const data = { status, accountingFinalized: finalized, settlementSubstatus } as const;
    await db.workflowRun.update({
      where: { id: work.run },
      data: { ...data, enqueuedAt: new Date(start), updatedAt: new Date(start + ms) },
    });
    await db.nodeRun.update({
      where: { id: work.node },
      data: {
        ...data,
        modelId:
          work === course.peer
            ? model.id
            : work === course.own
              ? 'private-model-identifier'
              : 'other-private-model',
      },
    });
  }
  await db.nodeRun.create({
    data: {
      tenantId,
      workflowRunId: course.peer.run,
      stepIndex: 0,
      modelId: model.id,
      status: 'FAILED',
      isActiveAttempt: false,
    },
  });
  const alert = {
    tenantId,
    reason: 'DISPUTED_PROVIDER_CHARGE',
    traceId: 'private-trace',
    nodeRunId: course.peer.node,
  };
  await db.reconciliationAlert.createMany({
    data: [alert, alert, { ...alert, nodeRunId: course.own.node, resolvedAt: new Date() }],
  });
  await db.transactionalOutbox.create({
    data: {
      tenantId,
      aggregateId: course.own.run,
      aggregateType: 'WorkflowRun',
      eventType: 'FAILED',
      status: 'DEAD_LETTER',
      payloadJson: { prompt: 'sensitive' },
      lastError: 'private upstream error',
    },
  });
  const now = Date.now() + 28800000;
  const day = (ago: number) => new Date(now - ago * 86400000).toISOString().slice(0, 10);
  const live = {
    tenantId,
    day: day(0),
    channel: 'SMS',
    simulated: false,
    requested: 10,
    sent: 3,
    providerErrors: 1,
    timeouts: 2,
    throttled: 3,
    costMicros: 9007199254740993n,
  };
  const mock = { tenantId, day: day(0), channel: 'SMS', simulated: true, requested: 1, sent: 1 };
  await db.verificationStat.createMany({
    data: [
      live,
      mock,
      { ...mock, day: day(29), channel: 'EMAIL' },
      { ...mock, day: day(30) },
      { ...mock, day: day(-1) },
      { ...mock, channel: 'secret-provider' },
    ],
  });
  const result = await request(await login('ops'));
  expect(result.statusCode, result.body).toBe(200);
  const bytes = [course.own, course.peer, project.own, project.peer].reduce(
    (n, w) => n + w.bytes.length,
    0,
  );
  const sample = {
    channel: 'SMS',
    day: day(0),
    simulated: true,
    requested: 1,
    sent: 1,
    failed: 0,
    providerErrors: 0,
    timeouts: 0,
    throttled: 0,
    pending: 0,
    costMicros: '0',
  };
  expect(result.json()).toEqual({
    tasks: {
      total: 4,
      succeeded: 1,
      failed: 1,
      partial: 0,
      cancelled: 0,
      inFlight: 1,
      unknown: 1,
      feeReview: 2,
      completed: 2,
      averageMs: 3001,
      p95Ms: 5001,
    },
    models: [
      { model: '其他模型', total: 3, failed: 0, unknown: 1, feeReview: 1 },
      { model: model.name, total: 1, failed: 1, unknown: 0, feeReview: 1 },
    ],
    alerts: { open: 2, deadLetters: 1 },
    storage: { count: 4, bytes: String(bytes) },
    verification: [
      {
        channel: 'SMS',
        day: day(0),
        simulated: false,
        requested: 10,
        sent: 3,
        failed: 6,
        providerErrors: 1,
        timeouts: 2,
        throttled: 3,
        pending: 1,
        costMicros: '9007199254740993',
      },
      sample,
      { ...sample, day: day(29), channel: 'EMAIL' },
    ],
  });
});
