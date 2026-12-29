import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createAiProviderAdapter, createStorageAdapter, redisOptions } from '@campus-ai/api/worker';
import { RedisMockProvider } from './mock-upstream.js';
import { transferLimits } from './transfer.js';
import { Consumer } from './consumer.js';
import { patrol, PatrolInterruptedError } from './patrol.js';
import { publisher, relayOnce } from './relay.js';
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
  const queue = new Queue(QUEUE_NAMES.AI_GENERATION, {
    prefix,
    connection: {
      ...connection,
      maxRetriesPerRequest: 1,
      commandTimeout: 5000,
      enableOfflineQueue: false,
    },
  });
  const redis = new Redis({ ...connection, maxRetriesPerRequest: 1 });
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
  const worker = new Worker<{ outboxId: string }>(
    queue.name,
    (job) => consumer.consume(job.data.outboxId),
    {
      prefix,
      connection: { ...connection, maxRetriesPerRequest: null },
      concurrency: 4,
    },
  );
  const report = () => console.error('[campus-ai-worker] processing failed');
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
  redis.on('error', report);
  // A single local loop has at most one in-flight tick. PG leases coordinate other processes.
  const loop = (interval: number, step: () => Promise<unknown>) => {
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
    tick();
    return () => {
      clearInterval(timer);
      return running;
    };
  };
  const send = publisher(queue);
  const stopRelay = loop(500, () => relayOnce(db, owner, send));
  const stopPatrol = loop(TIMEOUT_PATROL_THRESHOLD_MS, async () => {
    for (const { id } of await db.tenant.findMany({ select: { id: true } }))
      await patrol(db, id, owner, consumer).catch(report);
  });
  return async () => {
    await Promise.all([stopRelay(), stopPatrol()]);
    await Promise.all([worker.close(), manualPatrol.close()]);
    await queue.close();
    await redis.quit();
    await db.$disconnect();
  };
}
