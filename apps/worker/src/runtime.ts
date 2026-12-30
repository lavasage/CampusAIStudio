import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import {
  createAiProviderAdapter,
  createStorageAdapter,
  redisOptions,
  workerHeartbeat,
  workerLeaseMs,
} from '@campus-ai/api/worker';
import { RedisMockProvider } from './mock-upstream.js';
import { transferLimits } from './transfer.js';
import { Consumer } from './consumer.js';
import { patrol, PatrolInterruptedError } from './patrol.js';
import { publisher, relayBatch } from './relay.js';
import { checkStorage } from './storage-check.js';
import { QUEUE_NAMES, TIMEOUT_PATROL_THRESHOLD_MS } from './queues.js';

export { redisOptions };
export async function startWorker(env = process.env) {
  const limits = transferLimits(env);
  const configured = createAiProviderAdapter(env);
  if (configured.provider === 'volcengine-ark' && !env.CAS_ARK_MODELS)
    throw new Error('Missing CAS_ARK_MODELS');
  const storage = createStorageAdapter(env);
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  const prefix = env.WORKER_QUEUE_PREFIX || 'campus-ai';
  const owner = randomUUID();
  const connection = redisOptions(env.REDIS_URL ?? 'redis://127.0.0.1:48171');
  const redis = new Redis({ ...connection, maxRetriesPerRequest: 1, commandTimeout: 5000 });
  const report = () => console.error('[campus-ai-worker] processing failed');
  redis.on('error', report);
  let storageReady = false;
  const inaccessible = new Set<string>();
  const checkDelivery = async (nodeId?: string) => {
    const ok = await checkStorage(db, redis, prefix, storage, nodeId).catch(() => false);
    if (nodeId) {
      if (ok) inaccessible.delete(nodeId);
      else inaccessible.add(nodeId);
    } else storageReady = ok;
    if (!ok) console.error('[campus-ai-worker] API storage read check failed');
    return ok;
  };
  limits.checkDelivery = checkDelivery;
  if (!(await checkDelivery())) {
    redis.disconnect();
    await db.$disconnect();
    throw new Error('API storage read check failed before starting generation');
  }
  const queue = new Queue(QUEUE_NAMES.AI_GENERATION, {
    prefix,
    connection: {
      ...connection,
      maxRetriesPerRequest: 1,
      commandTimeout: 5000,
      enableOfflineQueue: false,
    },
  });
  const provider =
    configured.provider === 'mock' ? new RedisMockProvider(redis, prefix, env) : configured;
  const consumer = new Consumer(
    db,
    provider,
    storage,
    owner,
    env.PROVIDER_ACCOUNT || provider.provider,
    undefined,
    limits,
  );
  const failureKey = async () => (await workerHeartbeat(db, prefix)).key + ':relay-failed';
  const worker = new Worker<{ outboxId: string } | { failure: string }>(
    queue.name,
    async (job) => {
      if (job.name !== 'RELAY_PROBE') {
        if (!('outboxId' in job.data)) throw new Error('Missing outbox ID');
        return consumer.consume(job.data.outboxId);
      }
      // A delayed probe must not acknowledge a newer failure or a different DB.
      if (!('failure' in job.data) || job.id !== 'relay-probe-' + job.data.failure) return false;
      return redis.eval(
        "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0",
        1,
        await failureKey(),
        job.data.failure,
      );
    },
    {
      prefix,
      connection: { ...connection, maxRetriesPerRequest: null },
      concurrency: 4,
    },
  );
  const manualPatrol = new Worker<{ tenantId: string }>(
    QUEUE_NAMES.TIMEOUT_PATROL,
    async (job) => {
      try {
        return await patrol(db, job.data.tenantId, owner, consumer);
      } catch (error) {
        if (error instanceof PatrolInterruptedError) {
          await job.updateProgress({ checked: error.checked }).catch(report);
        }
        throw error;
      }
    },
    { prefix, connection: { ...connection, maxRetriesPerRequest: null } },
  );
  manualPatrol.on('error', report);
  worker.on('error', report);
  queue.on('error', report);
  // A single local loop has at most one in-flight tick. PG leases coordinate other processes.
  const loop = (interval: number, step: () => Promise<unknown>, immediate = true) => {
    let running: Promise<unknown> | undefined;
    const tick = () => {
      if (!running)
        running = step()
          .catch(report)
          .finally(() => {
            running = undefined;
          });
    };
    const timer = setInterval(tick, interval);
    if (immediate) tick();
    return () => {
      clearInterval(timer);
      return running;
    };
  };
  const send = publisher(queue);
  let lastRelay = -Infinity;
  const stopRelay = loop(500, async () => {
    const { claimed, delivered } = await relayBatch(db, owner, send);
    // Empty polls during backoff or after a dead letter prove nothing.
    if (claimed && !delivered) {
      console.error('[campus-ai-worker] no outbox messages delivered');
      await redis.set(await failureKey(), randomUUID());
    }
    lastRelay = performance.now();
  });
  // Even a gateway withholding all traffic must recover. Use the same queue,
  // priority and add path, with one outstanding non-billable job per failure.
  const stopRecovery = loop(
    3000,
    async () => {
      const failure = await redis.get(await failureKey());
      if (!failure || (await queue.isPaused())) return;
      await queue.add(
        'RELAY_PROBE',
        { failure },
        {
          jobId: 'relay-probe-' + failure,
          priority: 1,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    },
    false,
  );
  let nextCheck = performance.now() + 10000;
  const stopStorage = loop(
    2000,
    async () => {
      if (storageReady && performance.now() < nextCheck) return;
      if (await checkDelivery()) nextCheck = performance.now() + 10000;
      // A generic object cannot clear an individual delivery failure. Another
      // worker may have completed the transfer while this one was disconnected.
      if (inaccessible.size) {
        const ids = [...inaccessible];
        const pending = await db.nodeRun.findMany({
          where: {
            id: { in: ids },
            isActiveAttempt: true,
            status: 'TRANSFERRING',
            accountingFinalized: false,
          },
          select: { id: true },
        });
        const activeIds = new Set(pending.map((row) => row.id));
        for (const id of ids) if (!activeIds.has(id)) inaccessible.delete(id);
      }
    },
    false,
  );
  // The probe must not hold up the relay. Only renew after progress and
  // with both the blocking and command connections of the consumer ready.
  let connected = () => false;
  void Promise.all([worker.waitUntilReady(), worker.client, queue.client])
    .then((clients) => {
      connected = () => clients.every((c) => c.status === 'ready') && redis.status === 'ready';
    })
    .catch(report);
  const active = () =>
    storageReady &&
    !inaccessible.size &&
    performance.now() - lastRelay <= 2000 &&
    worker.isRunning() &&
    !worker.isPaused() &&
    connected();
  let leaseKey: string | undefined;
  const stopHeartbeat = loop(1000, async () => {
    if (!active()) return;
    const { key, now } = await workerHeartbeat(db, prefix);
    if (!active()) return;
    leaseKey = key;
    await redis
      .multi()
      .zremrangebyscore(key, '-inf', now)
      .zadd(key, now + workerLeaseMs, owner)
      .pexpire(key, workerLeaseMs)
      .exec();
  });
  const stopPatrol = loop(TIMEOUT_PATROL_THRESHOLD_MS, async () => {
    for (const { id } of await db.tenant.findMany({ select: { id: true } }))
      await patrol(db, id, owner, consumer).catch(report);
  });
  return async () => {
    const stopped = Promise.all([stopRelay(), stopPatrol(), stopStorage(), stopRecovery()]);
    await stopHeartbeat();
    if (leaseKey) await redis.zrem(leaseKey, owner).catch(report);
    await stopped;
    await Promise.all([worker.close(), manualPatrol.close()]);
    await queue.close();
    await redis.quit();
    await db.$disconnect();
  };
}
