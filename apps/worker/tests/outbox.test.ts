import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Queue, type Job } from 'bullmq';
import { claimNode, GatewayError } from '@campus-ai/api/worker';
import type { AiProviderAdapter } from '@campus-ai/shared';
import {
  claimOutbox,
  deliveryFailed,
  NotEnqueued,
  published,
  publisher,
  relayOnce,
} from '../src/relay.js';
import { patrol } from '../src/patrol.js';
import { child, harness, invariant, latch, race, type Harness } from './fixture.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
}, 30_000);
const claim = (owner: string) => h.db.$transaction((tx) => claimOutbox(tx, owner));
const expireEvent = (id: string) =>
  h.db.transactionalOutbox.update({ where: { id }, data: { availableAt: new Date(0) } });

it('T-O1 · 60 rows, two simultaneous PostgreSQL claimants and 60 distinct BullMQ jobs', async () => {
  const r = await h.order();
  await h.db.transactionalOutbox.createMany({
    data: Array.from({ length: 59 }, () => ({
      tenantId: r.tenantId,
      aggregateType: 'WorkflowRun',
      aggregateId: r.runId,
      eventType: 'WORKFLOW_QUEUED',
      payloadJson: { nodeIds: [r.first.id] },
      traceId: randomUUID(),
    })),
  });
  const bothClaimed = latch();
  let transactions = 0;
  const { connections, outcomes } = await race(
    h.db,
    ['relay-A', 'relay-B'].map((owner) => async (tx) => {
      const rows = await claimOutbox(tx, owner);
      if (++transactions === 2) bothClaimed.open();
      // Neither claimant may commit until both have acquired disjoint rows.
      await Promise.race([
        bothClaimed.wait,
        delay(5000, undefined, { ref: false }).then(() => {
          throw Error('Blocked on the other relay');
        }),
      ]);
      return rows;
    }),
  );
  expect(connections).toBe(2);
  const batches = outcomes.map((o) => {
    if (!o.ok) throw Error(o.code);
    return o.value;
  });
  expect(batches.map((b) => b.length).sort((a, b) => a - b)).toEqual([10, 50]);
  const claims = batches.flat();
  expect(new Set(claims.map((e) => e.leaseOwner))).toEqual(new Set(['relay-A', 'relay-B']));
  expect(new Set(claims.map((e) => e.leaseToken)).size).toBe(60);
  await Promise.all(
    claims.map(async (e) => {
      await h.send(e);
      expect(await published(h.db, e)).toBe(1);
    }),
  );
  const jobs = await h.queue.getJobs(['prioritized', 'waiting']);
  expect(jobs).toHaveLength(60);
  expect(new Set(jobs.map((j) => j.id))).toEqual(new Set(claims.map((e) => e.id)));
  expect(await h.db.transactionalOutbox.count({ where: { status: 'PUBLISHED' } })).toBe(60);
}, 20_000);

it('T-O2 · a 30s-expired relay cannot publish, back off or dead-letter a live claim by the same owner', async () => {
  const r = await h.order();
  const [old] = await claim('same-owner');
  const attempts: string[] = [];
  const add = async (e: NonNullable<typeof old>) => {
    attempts.push(e.id);
    return h.send(e) as Promise<Job>;
  };
  await add(old!);
  await delay(30_100);
  const [next] = await claim('same-owner');
  expect(next).toMatchObject({ id: r.event.id, status: 'PENDING', leaseOwner: 'same-owner' });
  expect(next!.leaseToken).not.toBe(old!.leaseToken);
  expect(await published(h.db, old!)).toBe(0);
  expect(await deliveryFailed(h.db, old!, new Error('late retry'))).toBe(0);
  await h.db.transactionalOutbox.update({ where: { id: r.event.id }, data: { attempts: 4 } });
  expect(await deliveryFailed(h.db, old!, new NotEnqueued('late fifth failure'))).toBe(0);
  expect(
    await h.db.transactionalOutbox.findUniqueOrThrow({ where: { id: r.event.id } }),
  ).toMatchObject({
    status: 'PENDING',
    leaseToken: next!.leaseToken,
    attempts: 4,
  });
  const job = await add(next!);
  expect(await published(h.db, next!)).toBe(1);
  expect(attempts).toEqual([r.event.id, r.event.id]);
  expect(await h.queue.getJobCounts('prioritized')).toMatchObject({ prioritized: 1 });
  const proc = spawn(
    process.execPath,
    [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
    {
      windowsHide: true,
      env: {
        ...process.env,
        DATABASE_URL: h.database.url,
        WORKER_QUEUE_PREFIX: h.prefix,
        PROVIDER_ACCOUNT: h.account,
        STORAGE_LOCAL_DIR: h.root,
        STORAGE_PROVIDER: 'local',
        AI_GATEWAY_PROVIDER: 'mock',
        AI_MOCK_FAULT_MODE: 'none',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let errors = '';
  proc.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const ended = new Promise<void>((resolve, reject) => {
    proc.on('error', reject);
    proc.on('exit', () => resolve());
  });
  try {
    await Promise.race([
      job.waitUntilFinished(h.events, 12_000),
      ended.then(() => {
        throw Error(errors || 'Worker exited');
      }),
    ]);
    await vi.waitFor(
      async () => {
        expect((await h.parentRun(r.runId)).status, errors).toBe('SUCCEEDED');
      },
      { timeout: 12_000, interval: 100 },
    );
  } finally {
    proc.kill();
    await ended;
  }
  expect(await h.keys('mock-order:*')).toHaveLength(1);
  expect(await h.entries(r.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
  ]);
}, 50_000);

it('T-O3 · both crash windows, active and stale deliveries, timed same-key retry, lookup-only miss and later evidence', async () => {
  const first = await h.order();
  const dead = await child(h, first, 'before-submit');
  expect(dead.code, dead.output).toBe(84);
  const abandoned = await h.node(first.first.id);
  expect(abandoned).toMatchObject({
    logicalAttempt: 1,
    clientRequestKey: first.first.id + ':r1',
    leaseEpoch: 1,
    workerLeaseOwner: 'pid-' + dead.pid,
  });
  expect(abandoned.workerLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  expect(await h.keys('mock-order:*')).toHaveLength(0);
  await h.expireWorker(first.first.id);
  await h.finish(first.runId);
  expect(await h.keys('mock-order:*')).toHaveLength(1);
  expect(await h.entries(first.runId)).toHaveLength(1);
  expect((await h.node(first.first.id)).upstreamTaskId).toBeTruthy();

  const second = await h.order();
  const accepted = latch(),
    resume = latch();
  const original = h.provider.submit.bind(h.provider);
  const submit = vi.spyOn(h.provider, 'submit').mockImplementationOnce(async (req) => {
    const receipt = await original(req);
    accepted.open();
    await resume.wait;
    return { ...receipt, upstreamTaskId: 'obsolete-executor-receipt' };
  });
  const [e] = await claim('relay');
  const originalJob = (await h.send(e!)) as Job;
  await published(h.db, e!);
  try {
    await accepted.wait;
    const inProgress = await h.node(second.first.id);
    expect(inProgress).toMatchObject({
      upstreamTaskId: null,
      leaseEpoch: 1,
      logicalAttempt: 1,
      status: 'RUNNING',
    });
    const duplicate = () => h.queue.add('redelivery', { outboxId: e!.id }, { jobId: randomUUID() });
    expect(await (await duplicate()).waitUntilFinished(h.events, 6000)).toBe(false);
    expect((await h.node(second.first.id)).leaseEpoch).toBe(1);
    await h.expireWorker(second.first.id);
    expect(await (await duplicate()).waitUntilFinished(h.events, 6000)).toBe(true);
    expect(await h.node(second.first.id)).toMatchObject({
      leaseEpoch: 2,
      logicalAttempt: 1,
      clientRequestKey: inProgress.clientRequestKey,
    });
  } finally {
    resume.open();
  }
  await originalJob.waitUntilFinished(h.events, 6000);
  await h.finish(second.runId);
  expect((await h.node(second.first.id)).upstreamTaskId).toBe(
    (await h.provider.findByKey(submit.mock.calls[0]![0]))!.upstreamTaskId,
  );
  expect(submit).toHaveBeenCalledTimes(1);
  expect(await h.keys('mock-order:*')).toHaveLength(2);
  expect(await h.entries(second.runId)).toHaveLength(1);
  submit.mockRestore();

  const retry = await h.order();
  const transient = vi
    .spyOn(h.provider, 'submit')
    .mockRejectedValueOnce(new GatewayError('UPSTREAM_UNAVAILABLE', 503));
  h.use(h.makeConsumer(h.provider, h.storage, 120_000));
  await h.tick();
  const waiting = await h.node(retry.first.id);
  expect(waiting).toMatchObject({
    status: 'RETRY_WAIT',
    clientRequestKey: retry.first.id + ':r1',
    logicalAttempt: 1,
  });
  expect(waiting.nextRetryAt!.getTime()).toBeGreaterThan(Date.now());
  expect(await claim('too-early')).toHaveLength(0);
  expect(await h.makeConsumer().execute(retry.tenantId, retry.first.id)).toBe(false);
  expect(await h.keys('mock-order:*')).toHaveLength(2);
  await h.db.nodeRun.update({ where: { id: retry.first.id }, data: { nextRetryAt: new Date(0) } });
  const wake = await h.db.transactionalOutbox.findFirstOrThrow({
    where: { aggregateId: retry.first.id, status: 'PENDING' },
  });
  await expireEvent(wake.id);
  h.use(h.makeConsumer());
  await h.finish(retry.runId);
  expect(transient.mock.calls.map(([req]) => req.idempotencyKey)).toEqual([
    waiting.clientRequestKey,
    waiting.clientRequestKey,
  ]);
  expect(await h.keys('mock-order:*')).toHaveLength(3);
  expect(await h.entries(retry.runId)).toHaveLength(1);
  transient.mockRestore();

  const q = await h.order();
  const unconfirmed = await claimNode(
    h.db,
    q.tenantId,
    q.first.id,
    'lost-before-submit',
    h.account,
  );
  await h.expireWorker(q.first.id);
  const lookup: AiProviderAdapter = {
    provider: 'mock',
    findByKey: vi.fn(async () => null),
    submit: vi.fn(original),
    pollTask: h.provider.pollTask.bind(h.provider),
    cancelTask: h.provider.cancelTask.bind(h.provider),
  };
  h.use(h.makeConsumer(lookup));
  await h.tick();
  expect(lookup.findByKey).toHaveBeenCalledOnce();
  expect(lookup.submit).toHaveBeenCalledTimes(0);
  expect(await h.node(q.first.id)).toMatchObject({ status: 'UNKNOWN_TIMEOUT', frozenPoints: 13 });
  expect(
    await h.db.reconciliationAlert.count({
      where: { nodeRunId: q.first.id, reason: 'UNCONFIRMED_PROVIDER_ACCEPTANCE' },
    }),
  ).toBe(1);
  expect(await h.entries(q.runId)).toHaveLength(0);
  const remote = await original(unconfirmed!.request);
  await h.callback(
    { ...(await h.node(q.first.id)), upstreamTaskId: remote.upstreamTaskId },
    'SUCCEEDED',
  );
  await h.finish(q.runId);
  expect(lookup.submit).toHaveBeenCalledTimes(0);
  expect(await h.entries(q.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
  ]);
  expect(await h.keys('mock-order:*')).toHaveLength(4);
  const lost = await h.order();
  const acknowledged = await child(h, lost, 'after-accept');
  expect(acknowledged.code, acknowledged.output).toBe(85);
  expect(await h.node(lost.first.id)).toMatchObject({
    leaseEpoch: 1,
    upstreamTaskId: null,
    clientRequestKey: lost.first.id + ':r1',
  });
  expect(await h.keys('mock-order:*')).toHaveLength(5);
  await h.expireWorker(lost.first.id);
  h.use(h.makeConsumer());
  await h.finish(lost.runId);
  expect(await h.keys('mock-order:*')).toHaveLength(5);
  expect(await h.entries(lost.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
  ]);
}, 45_000);

it('T-O4 · fifth definite pre-dispatch failure releases, fifth ambiguous failure waits for a verified order', async () => {
  const offline = new Queue(h.queue.name, {
    prefix: h.prefix,
    connection: h.queue.opts.connection,
  });
  await offline.waitUntilReady();
  await offline.close();
  const unavailable = publisher(offline);
  for (const uncertain of [false, true]) {
    const r = await h.order();
    h.use(h.makeConsumer(h.provider, h.storage, 120_000));
    for (let attempt = 1; attempt <= 5; attempt++) {
      const count = await relayOnce(h.db, 'relay', async (e) => {
        if (uncertain && attempt === 1) {
          await h.start();
          await ((await h.send(e)) as Job).waitUntilFinished(h.events, 6000);
          throw Error('Redis ACK lost');
        }
        return unavailable(e);
      });
      expect(count).toBe(1);
      expect(!!(await h.queue.getJob(r.event.id))).toBe(uncertain);
      const stored = await h.db.transactionalOutbox.findUniqueOrThrow({
        where: { id: r.event.id },
      });
      expect(stored.attempts).toBe(attempt);
      expect(stored.status).toBe(attempt < 5 ? 'PENDING' : 'DEAD_LETTER');
      if (attempt < 5) await expireEvent(r.event.id);
    }
    const alerts = await h.db.reconciliationAlert.findMany({ where: { nodeRunId: r.first.id } });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.reason).toContain(uncertain ? 'VERIFY_UPSTREAM' : 'NOT_ENQUEUED_RELEASED');
    if (uncertain) {
      expect(await h.entries(r.runId)).toHaveLength(0);
      expect((await h.parentRun(r.runId)).frozenPoints).toBe(13);
      await h.stale(r.runId);
      await h.db.nodeRun.update({ where: { id: r.first.id }, data: { nextRetryAt: null } });
      const poll = vi.spyOn(h.provider, 'pollTask');
      expect(await patrol(h.db, r.tenantId, 'reconcile', h.makeConsumer())).toMatchObject({
        checked: 1,
      });
      expect(poll).toHaveBeenCalledOnce();
    }
    expect(await h.entries(r.runId)).toEqual([
      expect.objectContaining({ eventType: uncertain ? 'SETTLED' : 'RELEASED', deltaPoints: 13 }),
    ]);
    expect((await h.parentRun(r.runId)).frozenPoints).toBe(0);
    expect(await h.keys('mock-order:*')).toHaveLength(uncertain ? 1 : 0);
    await invariant(h.db, r.s);
  }
  // Redis may lose the command as well as its reply. The durable pre-submit identity distinguishes
  // this still-unclaimed workflow from the already accepted order above.
  const lost = await h.order();
  for (let i = 0; i < 5; i++) {
    expect(
      await relayOnce(h.db, 'relay', async () => {
        throw Error('Connection lost during enqueue');
      }),
    ).toBe(1);
    if (i < 4) await expireEvent(lost.event.id);
  }
  expect(await h.queue.getJob(lost.event.id)).toBeUndefined();
  expect(await h.node(lost.first.id)).toMatchObject({
    status: 'QUEUED',
    logicalAttempt: 0,
    clientRequestKey: null,
  });
  expect(await h.entries(lost.runId)).toHaveLength(0);
  expect(
    await h.db.transactionalOutbox.findUniqueOrThrow({ where: { id: lost.event.id } }),
  ).toMatchObject({
    status: 'DEAD_LETTER',
    enqueueUncertain: true,
    attempts: 5,
  });
  await h.stale(lost.runId);
  expect(await patrol(h.db, lost.tenantId, 'recover-transport', h.makeConsumer())).toEqual({
    acquired: true,
    checked: 1,
  });
  h.use(h.makeConsumer());
  await h.finish(lost.runId);
  expect(await h.keys('mock-order:*')).toHaveLength(2);
  expect(await h.entries(lost.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
  ]);
}, 20_000);
