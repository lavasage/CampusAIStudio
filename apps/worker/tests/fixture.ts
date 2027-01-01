import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Redis } from 'ioredis';
import { Queue, QueueEvents, Worker, type Job } from 'bullmq';
import { expect } from 'vitest';
import { LocalStorageAdapter } from '@campus-ai/api/worker';
import type { AiProviderAdapter, BillingUnit, StorageAdapter, SubmitRun } from '@campus-ai/shared';
import { buildApp } from '../../api/src/app.js';
import { createTestDatabase } from '../../api/tests/database.js';
import { school, steps, type Person } from '../../api/tests/ledger-fixture.js';
import { Consumer } from '../src/consumer.js';
import { QUEUE_NAMES } from '../src/queues.js';
import { RedisMockProvider } from '../src/mock-upstream.js';
import { publisher, relayOnce } from '../src/relay.js';
import { redisOptions } from '../src/runtime.js';

export { race, steps, invariant } from '../../api/tests/ledger-fixture.js';
export type Harness = Awaited<ReturnType<typeof harness>>;
export type Order = Awaited<ReturnType<Harness['order']>>;
export function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
export async function harness(suite: 'wp2' | 'wp4' = 'wp4') {
  const redisUrl = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
  const url = new URL(redisUrl);
  if (url.hostname !== '127.0.0.1' || url.port !== '48171')
    throw new Error('WP4 requires isolated local Redis :48171');
  const database = await createTestDatabase(suite);
  const { db } = database;
  const prefix = 'cais-wp4-' + randomUUID();
  const connection = redisOptions(redisUrl);
  const redis = new Redis({ ...connection, maxRetriesPerRequest: 1 });
  const queue = new Queue(QUEUE_NAMES.AI_GENERATION, { prefix, connection });
  const events = new QueueEvents(queue.name, { prefix, connection });
  const parent = join(process.cwd(), 'node_modules', '.cache');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'objects-'));
  const storage = new LocalStorageAdapter({ root });
  const provider = new RedisMockProvider(redis, prefix);
  const account = 'wp4';
  const secret = randomUUID();
  const app = await buildApp({
    db,
    storageAdapter: storage,
    callback: { account, secret },
    patrolEnv: { ...process.env, REDIS_URL: redisUrl, WORKER_QUEUE_PREFIX: prefix },
  });
  const makeConsumer = (
    upstream: AiProviderAdapter = provider,
    store: StorageAdapter = storage,
    delay = 0,
  ) => new Consumer(db, upstream, store, randomUUID(), account, delay);
  let consumer = makeConsumer();
  let worker: Worker | undefined;
  const start = async () => {
    if (!worker) {
      worker = new Worker(queue.name, (job) => consumer.consume(job.data.outboxId), {
        connection,
        prefix,
        concurrency: 4,
      });
      await worker.waitUntilReady();
    }
  };
  await Promise.all([queue.waitUntilReady(), events.waitUntilReady(), redis.ping()]);
  const api = async (
    actor: Person,
    path: string,
    body: Record<string, unknown>,
    expected = 200,
    key?: string,
  ) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1' + path,
      payload: body,
      headers: {
        cookie: actor.cookie,
        ...(key && { 'idempotency-key': key }),
      },
    });
    expect(res.statusCode, res.body).toBe(expected);
    return res.json();
  };
  const order = async (
    opts: { billing?: BillingUnit; steps?: SubmitRun['steps']; budget?: number } = {},
  ) => {
    const s = await school(db, randomUUID(), 1);
    const student = s.students[0]!;
    const { spaceId, assignmentId } = await db.$transaction(async (tx) => {
      const budget = opts.budget ?? 2_000;
      await tx.semesterBudget.update({
        where: { id: s.semesterId },
        data: { regularAvailPoints: { decrement: budget } },
      });
      const { id: spaceId } = await tx.space.create({
        data: {
          tenantId: s.tenantId,
          semesterId: s.semesterId,
          name: 'Film studio',
          type: 'PROJECT',
          budgetPoints: budget,
          ownerId: s.teacher.userId,
        },
      });
      const member = { tenantId: s.tenantId, spaceId, userId: student.userId };
      await tx.spaceMember.create({ data: member });
      await tx.memberWallet.create({ data: { ...member, personalLimitPoints: budget } });
      const { id: assignmentId } = await tx.assignment.create({
        data: {
          tenantId: s.tenantId,
          spaceId,
          title: 'Studio',
          billingUnit: opts.billing ?? 'PER_STEP',
          allowedModelIds: steps.map((s) => s.modelId),
        },
      });
      return { spaceId, assignmentId };
    });
    const input = { spaceId, assignmentId, steps: opts.steps ?? [steps[0]!], prompt: 'Courtyard' };
    const { runId } = (await api(student, '/workflows/runs', input, 202, randomUUID())) as {
      runId: string;
    };
    const nodes = await db.nodeRun.findMany({
      where: { workflowRunId: runId },
      orderBy: { stepIndex: 'asc' },
    });
    const event = await db.transactionalOutbox.findFirstOrThrow({ where: { aggregateId: runId } });
    expect(nodes).toHaveLength(input.steps.length);
    return {
      s,
      tenantId: s.tenantId,
      student,
      spaceId,
      assignmentId,
      runId,
      nodes,
      event,
      first: nodes[0]!,
    };
  };
  const send = publisher(queue);
  const tick = async () => {
    await start();
    const jobs: Job[] = [];
    const count = await relayOnce(db, 'relay', async (row) => {
      jobs.push((await send(row)) as Job);
    });
    await Promise.all(jobs.map((job) => job.waitUntilFinished(events, 6000)));
    return count;
  };
  const parentRun = (runId: string) => db.workflowRun.findUniqueOrThrow({ where: { id: runId } });
  const node = (id: string) => db.nodeRun.findUniqueOrThrow({ where: { id } });
  const finish = async (runId: string) => {
    for (let i = 0; i < 30; i++) {
      if ((await parentRun(runId)).accountingFinalized) return;
      expect(await tick(), 'pending durable wakeup').toBeGreaterThan(0);
    }
    throw new Error('Workflow did not reach a terminal state');
  };
  const entries = (runId: string) =>
    db.walletLedgerEntry.findMany({
      where: { taskId: runId, eventType: { in: ['SETTLED', 'RELEASED'] } },
      orderBy: { id: 'asc' },
    });
  const expireWorker = async (id: string) =>
    db.nodeRun.update({
      where: { id },
      data: { workerLeaseExpiresAt: new Date(0), transferLeaseExpiresAt: new Date(0) },
    });
  const stale = async (runId: string) =>
    db.workflowRun.update({
      where: { id: runId },
      data: { enqueuedAt: new Date(Date.now() - 31 * 60_000) },
    });
  const expireSource = async (id: string) =>
    db.nodeRun.update({
      where: { id },
      data: {
        transferStartedAt: new Date(Date.now() - 25 * 3_600_000),
        sourceExpiresAt: new Date(Date.now() - 3_600_000),
      },
    });
  async function keys(pattern: string) {
    const found: string[] = [];
    let cursor = '0';
    do {
      const page = await redis.scan(cursor, 'MATCH', prefix + ':' + pattern, 'COUNT', 100);
      cursor = page[0];
      found.push(...page[1]);
    } while (cursor !== '0');
    return found;
  }
  const callback = async (
    n: { id: string; tenantId: string; logicalAttempt: number; upstreamTaskId: string | null },
    status: string,
    eventId: string = randomUUID(),
    changes: Record<string, unknown> = {},
    signingKey: string = secret,
    expected = 200,
  ) => {
    const body = JSON.stringify({
      tenantId: n.tenantId,
      providerAccount: account,
      eventId,
      nodeRunId: n.id,
      logicalAttempt: n.logicalAttempt,
      upstreamTaskId: n.upstreamTaskId,
      status,
      ...changes,
    });
    const r = await app.inject({
      method: 'POST',
      url: '/api/v1/providers/' + account + '/callback',
      payload: body,
      headers: {
        'content-type': 'application/json',
        'x-provider-signature': createHmac('sha256', signingKey).update(body).digest('hex'),
      },
    });
    expect(r.statusCode, r.body).toBe(expected);
    return r.json() as { id: string };
  };
  const close = async () => {
    try {
      await worker?.close();
      await events.close();
      await queue.obliterate({ force: true });
      await queue.close();
      const remaining = await keys('*');
      if (remaining.length) await redis.unlink(...remaining);
      expect(await keys('*'), 'Redis namespace removed').toEqual([]);
    } finally {
      try {
        await redis.quit();
        await app.close();
      } finally {
        try {
          await database.dispose();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  };
  return {
    async content(actor: Person, assetId: string) {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/assets/' + assetId + '/content',
        headers: { cookie: actor.cookie },
      });
      return { status: response.statusCode, bytes: response.rawPayload };
    },
    db,
    database,
    redis,
    prefix,
    queue,
    events,
    root,
    storage,
    account,
    secret,
    provider,
    makeConsumer,
    use: (c: Consumer) => {
      consumer = c;
    },
    start,
    tick,
    api,
    callback,
    order,
    send,
    node,
    parentRun,
    finish,
    entries,
    expireWorker,
    expireSource,
    stale,
    keys,
    close,
  };
}

export function child(
  h: Harness,
  r: Order,
  mode: 'before-submit' | 'after-accept' | 'crash' | 'recover',
) {
  const script = fileURLToPath(new URL('./transfer-process.ts', import.meta.url));
  const proc = spawn(
    process.execPath,
    ['--import', 'tsx', script, mode, r.tenantId, r.first.id, h.root, h.prefix],
    {
      env: { ...process.env, DATABASE_URL: h.database.url },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let output = '';
  proc.stdout.on('data', (v) => (output += v));
  proc.stderr.on('data', (v) => (output += v));
  return new Promise<{ code: number | null; output: string; pid: number | undefined }>(
    (resolve, reject) => {
      const timer = setTimeout(() => proc.kill(), 15_000);
      proc.on('error', reject);
      proc.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, output, pid: proc.pid });
      });
    },
  );
}
