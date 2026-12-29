import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../../api/src/app.js';
import { createTestDatabase } from '../../api/tests/database.js';
import { school, testPort } from '../../api/tests/ledger-fixture.js';
import { startWorker } from '../src/runtime.js';
import { harness, invariant } from './fixture.js';

async function setup() {
  const h = await harness();
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    AI_GATEWAY_PROVIDER: 'mock',
    CAS_TENANT_CODE: 'local',
    CAS_VERIFICATION_MODE: 'mock',
    API_PORT: String(testPort),
    STORAGE_PROVIDER: 'local',
    STORAGE_LOCAL_DIR: h.root,
    PROVIDER_ACCOUNT: h.account,
    DATABASE_URL: h.database.url,
    REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:48171',
    WORKER_QUEUE_PREFIX: h.prefix,
  };
  const app = await buildApp({ db: h.db, patrolEnv: env, storageAdapter: h.storage });
  const probe = async (ready: boolean, server = app) => {
    const response = await server.inject('/ready/worker');
    expect(response.statusCode, response.body).toBe(ready ? 200 : 503);
    expect(response.json()).toEqual({ ready });
  };
  const close = async () => {
    await app.close();
    await h.close();
  };
  return { h, env, app, probe, close };
}

const eventually = { timeout: 20_000, interval: 100 };

it('keeps API health independent but fails the health command without a generation worker', async () => {
  const { env, app, probe, close } = await setup();
  const script = fileURLToPath(new URL('../../../infra/preflight.mjs', import.meta.url));
  // Check the actual HTTP traffic. A failed spawn or an unrelated configuration
  // error must not count as the command rejecting a missing generation worker.
  const responses: string[] = [];
  app.server.prependListener('request', (req, reply) => {
    reply.once('finish', () => responses.push(req.url + ' ' + reply.statusCode));
  });
  const health = async (ready: boolean) => {
    responses.length = 0;
    const cli = spawn(process.execPath, [script, 'health'], {
      env,
      windowsHide: true,
      timeout: 20_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    cli.stdout.on('data', (chunk) => {
      output += chunk;
    });
    const [code, signal] = await once(cli, 'close');
    expect(cli.killed).toBe(false);
    expect(signal).toBeNull();
    expect(responses.sort()).toEqual([
      '/health 200',
      '/ready 200',
      ready ? '/ready/worker 200' : '/ready/worker 503',
    ]);
    console.log('B2 PROBE', JSON.stringify({ responses, code }));
    expect(code).toBe(ready ? 0 : 1);
    expect(output.includes('"configuration":"ok"')).toBe(ready);
  };
  let stop;
  try {
    await app.listen({ host: '127.0.0.1', port: testPort });
    expect((await app.inject('/health')).statusCode).toBe(200);
    expect((await app.inject('/ready')).json()).toEqual({ ready: true });
    await health(false);
    await probe(false);
    stop = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    await health(true);
  } finally {
    await stop?.();
    await close();
  }
}, 120_000);

it('requires a live relay and consumer on the right queue and database, respecting pause and graceful shutdown', async () => {
  const { h, app, env, probe, close } = await setup();
  const other = await createTestDatabase('wp4');
  const wrongDb = await buildApp({ db: other.db, patrolEnv: env });
  const wrongQueue = await buildApp({
    db: h.db,
    patrolEnv: { ...env, WORKER_QUEUE_PREFIX: h.prefix + ':other' },
  });
  let first, second;
  try {
    await h.start(); // A generic BullMQ consumer has no working relay.
    await probe(false);
    first = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    await probe(false, wrongQueue);
    await probe(false, wrongDb);
    await h.queue.pause();
    await probe(false);
    expect((await app.inject('/ready')).statusCode).toBe(200);
    await h.queue.resume();
    await vi.waitFor(() => probe(true), eventually);
    second = await startWorker(env);
    await first();
    first = undefined;
    await vi.waitFor(() => probe(true), eventually);
    await second();
    second = undefined;
    await probe(false);
  } finally {
    await second?.();
    await first?.();
    await wrongDb.close();
    await wrongQueue.close();
    await other.dispose();
    await close();
  }
}, 120_000);

it('expires a killed process and recovers its accepted generation once without touching a second school', async () => {
  const { h, env, probe, close } = await setup();
  const proc = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('../src/index.ts', import.meta.url))],
    {
      env,
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  const exited = once(proc, 'close');
  let stop;
  try {
    await vi.waitFor(() => probe(true), eventually);
    const other = await school(h.db, randomUUID(), 1);
    const foreign = () =>
      h.db.semesterBudget.findUniqueOrThrow({ where: { id: other.semesterId } });
    const untouched = await foreign();
    const r = await h.order();
    const node = () => h.node(r.first.id);
    const run = () => h.parentRun(r.runId);
    const assets = () => h.db.assetObject.findMany({ where: { nodeRunId: r.first.id } });
    await vi.waitFor(async () => {
      expect(await (await h.queue.getJob(r.event.id))?.getState()).toBe('completed');
      expect((await node()).status).toBe('RUNNING');
    }, eventually);
    expect(proc.kill('SIGKILL')).toBe(true);
    await exited;
    const accepted = (await node()).upstreamTaskId;
    expect(accepted).toBeTruthy();
    const orders = () => h.keys('mock-order:*');
    expect(await orders()).toEqual([h.prefix + ':mock-order:' + accepted]);
    await vi.waitFor(() => probe(false), eventually);
    expect(await run()).toMatchObject({
      accountingFinalized: false,
      frozenPoints: 13,
      settledPoints: 0,
    });
    expect(await h.entries(r.runId)).toHaveLength(0);
    expect(await assets()).toHaveLength(0);
    const snapshot = async () => {
      const {
        id,
        tenantId,
        studentId,
        status,
        accountingFinalized,
        frozenPoints,
        settledPoints,
        releasedPoints,
      } = await run();
      return {
        id,
        tenantId,
        studentId,
        status,
        accountingFinalized,
        frozenPoints,
        settledPoints,
        releasedPoints,
        accepted: (await node()).upstreamTaskId,
        orders: (await orders()).length,
        entries: (await h.entries(r.runId)).map(({ taskId, eventType, deltaPoints }) => ({
          taskId,
          eventType,
          deltaPoints,
        })),
        assets: (await assets()).map(({ id, sha256 }) => ({ id, sha256 })),
      };
    };
    const interrupted = await snapshot();
    stop = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    await vi.waitFor(async () => expect((await run()).accountingFinalized).toBe(true), eventually);
    // Replay a completed delivery under a different queue job id.
    const replay = await h.queue.add('WORKFLOW_QUEUED', { outboxId: r.event.id });
    await replay.waitUntilFinished(h.events, 10_000);
    expect(await run()).toMatchObject({
      status: 'SUCCEEDED',
      frozenPoints: 0,
      settledPoints: 13,
      releasedPoints: 0,
    });
    expect(await orders()).toEqual([h.prefix + ':mock-order:' + accepted]);
    expect((await node()).upstreamTaskId).toBe(accepted);
    expect(await h.entries(r.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 13 }]);
    const saved = await assets();
    expect(saved).toHaveLength(1);
    const asset = saved[0]!;
    const result = await h.content(r.student, asset.id);
    expect(result.status).toBe(200);
    expect(result.bytes.length).toBeGreaterThan(0);
    const digest = createHash('sha256').update(result.bytes).digest('hex');
    expect(digest).toBe(asset.sha256);
    const denied = (await h.content(other.students[0]!, asset.id)).status;
    expect(denied).toBe(403);
    expect(await foreign()).toEqual(untouched);
    const foreignEntries = await h.db.walletLedgerEntry.count({
      where: { tenantId: other.tenantId },
    });
    expect(foreignEntries).toBe(0);
    await invariant(h.db, r.s);
    const replayState = await replay.getState();
    expect(replayState).toBe('completed');
    console.log(
      'B2 RECOVERY',
      JSON.stringify({
        interrupted,
        after: await snapshot(),
        original: r.event.id,
        replay: replay.id,
        replayState,
        assetId: asset.id,
        digest,
        bytes: result.bytes.length,
        denied,
        foreignTenant: other.tenantId,
        foreignEntries,
      }),
    );
  } finally {
    if (!proc.killed) proc.kill('SIGKILL');
    await exited;
    await stop?.();
    await close();
  }
}, 120_000);
