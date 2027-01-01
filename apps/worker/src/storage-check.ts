import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import type { Redis } from 'ioredis';
import {
  deliveryCheckMs,
  probeObject,
  workerHeartbeat,
  workerLeaseMs,
} from '@campus-ai/api/worker';
import type { StorageAdapter } from '@campus-ai/shared';

// Start both cleanups even if one adapter throws synchronously. Do not let
// shutdown close either client until both have finished.
async function cleanupProbe(
  removeEntry: () => Promise<unknown>,
  removeObject: () => Promise<unknown>,
) {
  const tasks = await Promise.allSettled([
    Promise.resolve().then(removeEntry),
    Promise.resolve().then(removeObject),
  ]);
  for (const task of tasks) if (task.status === 'rejected') throw task.reason;
}

// Never trust matching directory names or a worker reading its own writes.
// Each API on this database and queue must read a fresh, unpredictable body.
export async function checkStorage(
  db: PrismaClient,
  redis: Redis,
  prefix: string,
  storage: StorageAdapter,
  nodeId?: string,
) {
  const { key, now } = await workerHeartbeat(db, prefix);
  const probes = key + ':probes';
  const readers = key + ':readers';
  const id = randomUUID();
  const body = Buffer.from(randomUUID());
  const expected = createHash('sha256').update(body).digest('hex');
  const duration = nodeId ? deliveryCheckMs : workerLeaseMs;
  const challenge = nodeId ? id + ':' + nodeId : id;
  const deadline = AbortSignal.timeout(duration);
  try {
    await storage.upload({
      key: probeObject(id),
      body,
      contentType: 'application/octet-stream',
      signal: deadline,
    });
    await redis
      .multi()
      .zremrangebyscore(probes, '-inf', now)
      .zadd(probes, now + duration, challenge)
      .pexpire(probes, deliveryCheckMs)
      .zremrangebyscore(readers, '-inf', now)
      .exec();
    const active = new Set<string>();
    while (!deadline.aborted) {
      for (const reader of await redis.zrange(readers, 0, -1)) active.add(reader);
      if (active.size) {
        const replies = await redis.mget(
          ...Array.from(active, (reader) => key + ':proof:' + challenge + ':' + reader),
        );
        if (replies.some((digest) => digest !== null && digest !== expected)) return false;
        if (replies.every((digest) => digest === expected)) return !deadline.aborted;
      }
      await sleep(100);
    }
    return false;
  } finally {
    await cleanupProbe(
      () => redis.zrem(probes, challenge),
      () => storage.delete(probeObject(id)),
    );
  }
}
