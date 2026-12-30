import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { workerHeartbeat } from '@campus-ai/api/worker';
import { buildApp } from '../../api/src/app.js';
import { createTestDatabase } from '../../api/tests/database.js';
import { school, testPort } from '../../api/tests/ledger-fixture.js';
import { startWorker } from '../src/runtime.js';
import { harness, invariant, latch } from './fixture.js';
import { checkStorage } from '../src/storage-check.js';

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

it('review: generation readiness must fail when every queue add fails despite connected Redis', async () => {
  const { h, app, env, probe, close } = await setup();
  let stop: Awaited<ReturnType<typeof startWorker>> | undefined;
  try {
    stop = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    // Only publishing fails. Keep the real Redis, SQL, heartbeat and HTTP handlers.
    const add = vi
      .spyOn(Object.getPrototypeOf(h.queue) as typeof h.queue, 'add')
      .mockRejectedValue(new Error('Synthetic generation publisher error'));
    try {
      const r = await h.order();
      const event = () => h.db.transactionalOutbox.findUniqueOrThrow({ where: { id: r.event.id } });
      await vi.waitFor(async () => expect((await event()).attempts).toBeGreaterThan(0), eventually);
      const sinceFirstFailure = Date.now();
      // Leave the real 1/2/4/8-second retry schedule intact, well beyond the 5-second lease.
      await vi.waitFor(async () => expect((await event()).status).toBe('DEAD_LETTER'), {
        timeout: 45_000,
        interval: 150,
      });
      const elapsed = Date.now() - sinceFirstFailure;
      const outbox = await event();
      const businessCalls = add.mock.calls.filter(([, data]) => data.outboxId === r.event.id);
      const job = await h.queue.getJob(r.event.id);
      const run = await h.parentRun(r.runId);
      const base = await app.inject('/ready');
      const health = await app.inject('/ready/worker');
      console.log(
        'REVIEW_RELAY',
        JSON.stringify({
          elapsed,
          attempts: outbox.attempts,
          status: outbox.status,
          addFailures: businessCalls.length,
          enqueued: !!job,
          frozenPoints: run.frozenPoints,
          redisReady: base.statusCode,
          worker: health.statusCode,
          body: health.json(),
        }),
      );
      expect(elapsed).toBeGreaterThan(5000);
      expect(businessCalls).toHaveLength(5);
      for (const [name] of add.mock.calls)
        expect([outbox.eventType, 'RELAY_PROBE']).toContain(name);
      expect(outbox.attempts).toBe(5);
      expect(job).toBeUndefined();
      expect(base.statusCode).toBe(200);
      expect.soft(health.statusCode).toBe(503);
      expect.soft(health.json()).toEqual({ ready: false });
      expect(run).toMatchObject({ settledPoints: 0, frozenPoints: 13 });
      expect(await h.entries(r.runId)).toHaveLength(0);
      expect(
        await h.db.reconciliationAlert.findMany({ where: { nodeRunId: r.first.id } }),
      ).toMatchObject([{ reason: 'DEAD_LETTER_VERIFY_UPSTREAM ' + r.event.id }]);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await probe(false);
      await stop();
      stop = undefined;
      stop = await startWorker(env);
      await new Promise((resolve) => setTimeout(resolve, 4500));
      await probe(false);
      const businessCount = await h.db.transactionalOutbox.count();
      const calls = await h.keys('mock-order:*');
      add.mockRestore();
      // No new business order may be needed for a traffic gate to open.
      const recovery = Date.now();
      await vi.waitFor(() => probe(true), { timeout: 12000, interval: 150 });
      const stillFrozen = await h.parentRun(r.runId);
      expect(stillFrozen).toMatchObject({ frozenPoints: 13, settledPoints: 0, releasedPoints: 0 });
      expect(await h.entries(r.runId)).toHaveLength(0);
      expect(await event()).toMatchObject({ status: 'DEAD_LETTER', attempts: 5 });
      expect(await h.db.transactionalOutbox.count()).toBe(businessCount);
      expect(await h.keys('mock-order:*')).toEqual(calls);
      expect(
        await h.db.reconciliationAlert.findMany({ where: { nodeRunId: r.first.id } }),
      ).toMatchObject([{ reason: 'DEAD_LETTER_VERIFY_UPSTREAM ' + r.event.id, resolvedAt: null }]);
      console.log('IDLE RELAY RECOVERY', {
        ms: Date.now() - recovery,
        businessCount,
        frozen: stillFrozen.frozenPoints,
      });
    } finally {
      add.mockRestore();
    }
    const next = await h.order();
    await vi.waitFor(
      async () => expect((await h.parentRun(next.runId)).status).toBe('SUCCEEDED'),
      eventually,
    );
    await vi.waitFor(() => probe(true), eventually);
    expect(await h.entries(next.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 13 }]);
  } finally {
    try {
      await stop?.();
    } finally {
      await close();
    }
  }
}, 120_000);

it('rejects a late probe for an older failure without creating an order', async () => {
  const { h, env, probe, close } = await setup();
  let stop;
  try {
    const { key } = await workerHeartbeat(h.db, h.prefix);
    const failureKey = key + ':relay-failed';
    const oldFailure = randomUUID(),
      latest = randomUUID();
    await h.queue.pause();
    await h.redis.set(failureKey, oldFailure);
    const stale = await h.queue.add(
      'RELAY_PROBE',
      { failure: oldFailure },
      { jobId: 'relay-probe-' + oldFailure },
    );
    await h.redis.set(failureKey, latest);
    const add = vi
      .spyOn(Object.getPrototypeOf(h.queue) as typeof h.queue, 'add')
      .mockRejectedValue(new Error('Publisher still offline'));
    stop = await startWorker(env);
    await probe(false);
    await h.queue.resume();
    expect(await stale.waitUntilFinished(h.events, 10000)).toBe(0);
    expect(await h.redis.get(failureKey)).toBe(latest);
    await probe(false);
    add.mockRestore();
    await vi.waitFor(() => probe(true), eventually);
    expect(await h.redis.get(failureKey)).toBeNull();
    expect(await h.db.transactionalOutbox.count()).toBe(0);
    expect(await h.keys('mock-order:*')).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await stop?.();
    await close();
  }
}, 60000);

it('waits for object cleanup even if Redis cleanup rejects first', async () => {
  const { h, close } = await setup();
  const started = latch(),
    release = latch();
  const remove = h.storage.delete.bind(h.storage);
  const failure = new Error('simulated probe zrem failure');
  const drop = vi.spyOn(h.redis, 'zrem').mockRejectedValueOnce(failure);
  const blocked = vi.spyOn(h.storage, 'delete').mockImplementationOnce(async (key) => {
    started.open();
    await release.wait;
    return remove(key);
  });
  let finished = false;
  const outcome = checkStorage(h.db, h.redis, h.prefix, h.storage)
    .catch((error: unknown) => error)
    .finally(() => {
      finished = true;
    });
  try {
    await started.wait;
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log('PROBE CLEANUP', { finishedWhileDeletePending: finished });
    expect(finished).toBe(false);
    release.open();
    expect(await outcome).toBe(failure);
  } finally {
    release.open();
    await outcome;
    drop.mockRestore();
    blocked.mockRestore();
    await close();
  }
}, 45000);

it('recovers from API storage interruption with no pending student work', async () => {
  const { h, env, probe, close } = await setup();
  let stop;
  try {
    stop = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    const read = vi
      .spyOn(h.storage, 'verifyObject')
      .mockRejectedValue(new Error('storage offline'));
    await vi.waitFor(() => probe(false), { timeout: 42000, interval: 200 });
    expect(read).toHaveBeenCalled();
    read.mockRestore();
    const recovered = Date.now();
    await vi.waitFor(() => probe(true), { timeout: 10000, interval: 100 });
    expect(await h.db.transactionalOutbox.count()).toBe(0);
    console.log('IDLE STORAGE RECOVERY', { ms: Date.now() - recovered });
  } finally {
    vi.restoreAllMocks();
    await stop?.();
    await close();
  }
}, 80000);

it('review: refuse a split store before generation and deliver the same order after repair', async () => {
  const { h, env, app, probe, close } = await setup();
  let stop;
  try {
    const r = await h.order();
    await expect(
      startWorker({ ...env, STORAGE_LOCAL_DIR: h.root + '/other-store' }),
    ).rejects.toThrow('API storage read check failed');
    await probe(false);
    expect(await h.parentRun(r.runId)).toMatchObject({ settledPoints: 0, frozenPoints: 13 });
    expect(await h.entries(r.runId)).toHaveLength(0);
    expect(await h.db.transactionalOutbox.findUnique({ where: { id: r.event.id } })).toMatchObject({
      status: 'PENDING',
      attempts: 0,
    });
    expect(await h.node(r.first.id)).toMatchObject({ upstreamTaskId: null });
    stop = await startWorker(env);
    await vi.waitFor(() => probe(true), eventually);
    await vi.waitFor(async () => expect((await h.parentRun(r.runId)).status).toBe('SUCCEEDED'), {
      timeout: 45000,
      interval: 200,
    });
    const asset = await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: r.first.id } });
    const run = await h.parentRun(r.runId);
    const content = await h.content(r.student, asset.id);
    const a = await app.inject('/ready');
    // Observe the actual steady state after the first heartbeat period.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const w = await app.inject('/ready/worker');
    console.log(
      'REVIEW_STORE',
      JSON.stringify({
        status: run.status,
        settled: run.settledPoints,
        frozen: run.frozenPoints,
        api: a.statusCode,
        worker: w.statusCode,
        download: content.status,
      }),
    );
    expect(a.statusCode).toBe(200);
    expect(run.settledPoints).toBe(13);
    expect(w.statusCode).toBe(200);
    expect(content.status).toBe(200);
    expect(createHash('sha256').update(content.bytes).digest('hex')).toBe(asset.sha256);
    expect(await h.entries(r.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 13 }]);
  } finally {
    try {
      await stop?.();
    } finally {
      await close();
    }
  }
}, 90_000);

it.each(['probe', 'asset'])(
  'holds the order if the API sees a different %s after startup and settles only once on recovery',
  async (failure) => {
    const { h, env, probe, close } = await setup();
    let stop: Awaited<ReturnType<typeof startWorker>> | undefined;
    try {
      stop = await startWorker(env);
      await vi.waitFor(() => probe(true), eventually);
      // Simulate one bad API reader. Worker PUT and its own verification still succeed.
      const read = h.storage.verifyObject.bind(h.storage);
      const disconnected = vi
        .spyOn(h.storage, 'verifyObject')
        .mockImplementation(async (key) =>
          key.startsWith('health/') === (failure === 'probe')
            ? { ...(await read(key)), sha256: '0'.repeat(64) }
            : read(key),
        );
      const r = await h.order();
      const alert = () =>
        h.db.reconciliationAlert.findMany({
          where: { nodeRunId: r.first.id, reason: 'DELIVERY_STORAGE_UNREACHABLE' },
        });
      await vi.waitFor(async () => {
        if (!(await h.parentRun(r.runId)).accountingFinalized)
          expect(await alert()).toHaveLength(1);
      }, eventually);
      const snapshot = await h.parentRun(r.runId);
      console.log('Delivery check', {
        failure,
        status: snapshot.status,
        settled: snapshot.settledPoints,
        frozen: snapshot.frozenPoints,
        reads: disconnected.mock.calls.map(([key]) =>
          key.startsWith('health/') ? 'probe' : 'asset',
        ),
      });
      expect(snapshot.accountingFinalized).toBe(false);
      expect(await alert()).toMatchObject([{ resolvedAt: null }]);
      if (failure === 'asset')
        expect(disconnected.mock.calls.some(([key]) => !key.startsWith('health/'))).toBe(true);
      await vi.waitFor(() => probe(false), eventually);
      expect(await h.parentRun(r.runId)).toMatchObject({
        status: 'TRANSFERRING',
        frozenPoints: 13,
        settledPoints: 0,
        releasedPoints: 0,
      });
      expect(await h.entries(r.runId)).toHaveLength(0);
      const orders = await h.keys('mock-order:*');
      expect(orders).toHaveLength(1);
      disconnected.mockRestore();
      await vi.waitFor(
        async () => expect((await h.parentRun(r.runId)).status).toBe('SUCCEEDED'),
        eventually,
      );
      await vi.waitFor(() => probe(true), eventually);
      expect(await h.keys('mock-order:*')).toEqual(orders);
      expect(await h.entries(r.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 13 }]);
      expect(await alert()).toMatchObject([{ resolvedAt: expect.any(Date) }]);
      const asset = await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: r.first.id } });
      const result = await h.content(r.student, asset.id);
      expect(result.status).toBe(200);
      expect(createHash('sha256').update(result.bytes).digest('hex')).toBe(asset.sha256);
    } finally {
      vi.restoreAllMocks();
      try {
        await stop?.();
      } finally {
        await close();
      }
    }
  },
  90_000,
);
