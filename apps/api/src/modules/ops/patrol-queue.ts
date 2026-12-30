import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import type { PrismaClient } from '@prisma/client';
import { storageReader, workerHeartbeat } from './worker-health.js';
import type { PatrolStatus, SessionUser, StorageAdapter } from '@campus-ai/shared';
import { ApiError, denied } from '../auth-edu/session.js';

export const patrolQueueName = 'campus-ai-timeout-patrol';
export function redisOptions(url: string) {
  const u = new URL(url);
  if (!['redis:', 'rediss:'].includes(u.protocol)) throw new Error('Invalid Redis URL');
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    db: Number(u.pathname.slice(1) || 0),
    username: decodeURIComponent(u.username) || undefined,
    password: decodeURIComponent(u.password) || undefined,
    ...(u.protocol === 'rediss:' && { tls: {} }),
  };
}
export function manualPatrolQueue(env = process.env) {
  let queue: Queue<{ tenantId: string }, { acquired: boolean; checked: number }> | undefined;
  function getQueue() {
    return (queue ??= new Queue(patrolQueueName, {
      prefix: env.WORKER_QUEUE_PREFIX || 'campus-ai',
      connection: {
        ...redisOptions(env.REDIS_URL ?? 'redis://127.0.0.1:48171'),
        maxRetriesPerRequest: 1,
        commandTimeout: 5000,
      },
    }));
  }
  return {
    watchStorage(db: PrismaClient, storage: StorageAdapter) {
      return storageReader(
        db,
        env.WORKER_QUEUE_PREFIX || 'campus-ai',
        storage,
        () => getQueue().client,
      );
    },
    async ping() {
      return (await getQueue().getWaitingCount()) >= 0;
    },
    async generationReady(db: PrismaClient) {
      const client = await getQueue().client;
      const { key, meta, now } = await workerHeartbeat(db, env.WORKER_QUEUE_PREFIX || 'campus-ai');
      const [latest, paused, failed] = await Promise.all([
        client.zrevrange(key, 0, 0, { WITHSCORES: true }),
        client.hexists(meta, 'paused'),
        client.get(key + ':relay-failed'),
      ]);
      return !failed && !paused && Number(latest[1]) > now;
    },
    async submit(actor: SessionUser, key: string) {
      const id = createHash('sha256')
        .update(JSON.stringify([actor.tenantId, actor.userId, key]))
        .digest('hex');
      await getQueue().add(
        'manual',
        { tenantId: actor.tenantId },
        {
          jobId: id,
          removeOnComplete: { age: 86400, count: 1000 },
          removeOnFail: { age: 86400, count: 1000 },
        },
      );
      return { id };
    },
    async status(actor: SessionUser, id: string): Promise<PatrolStatus> {
      async function ownedJob() {
        const job = await getQueue().getJob(id);
        if (!job || job.data.tenantId !== actor.tenantId) denied();
        return job;
      }
      const job = await ownedJob();
      const state = await job.getState();
      if (state === 'completed') {
        // getState reads Redis again. A job can finish after the first snapshot.
        const result = job.returnvalue ?? (await ownedJob()).returnvalue;
        if (!result) throw new ApiError(503, 'REQUEST_FAILED');
        return { id, status: result.acquired ? 'COMPLETED' : 'BUSY', checked: result.checked };
      }
      if (state === 'failed') {
        // A worker can lose the lease after checking some nodes. As with a
        // completed result, the initial snapshot can predate the final progress.
        const { progress } = await ownedJob();
        const count: unknown =
          typeof progress === 'object' && progress && 'checked' in progress ? progress.checked : 0;
        const checked =
          typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : 0;
        return { id, status: 'FAILED', checked };
      }
      return {
        id,
        status: state === 'active' ? 'RUNNING' : 'QUEUED',
        checked: 0,
      };
    },
    async close() {
      await queue?.close();
    },
  };
}
