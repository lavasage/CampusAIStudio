import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import type { Redis } from 'ioredis';
import { probeObject, workerHeartbeat, workerLeaseMs } from '@campus-ai/api/worker';
import type { StorageAdapter } from '@campus-ai/shared';

// Never trust matching directory names or a worker reading its own writes.
// Each API on this database and queue must read a fresh, unpredictable body.
export async function checkStorage(
  db: PrismaClient,
  redis: Redis,
  prefix: string,
  storage: StorageAdapter,
) {
  const { key, now } = await workerHeartbeat(db, prefix);
  const probes = key + ':probes';
  const readers = key + ':readers';
  const id = randomUUID();
  const body = Buffer.from(randomUUID());
  const expected = createHash('sha256').update(body).digest('hex');
  const deadline = AbortSignal.timeout(workerLeaseMs);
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
      .zadd(probes, now + workerLeaseMs, id)
      .pexpire(probes, workerLeaseMs)
      .zremrangebyscore(readers, '-inf', now)
      .exec();
    while (!deadline.aborted) {
      const active = await redis.zrange(readers, 0, -1);
      if (active.length) {
        const replies = await redis.mget(
          ...active.map((reader) => key + ':proof:' + id + ':' + reader),
        );
        if (replies.some((digest) => digest !== null && digest !== expected)) return false;
        if (replies.every((digest) => digest === expected)) return !deadline.aborted;
      }
      await sleep(100);
    }
    return false;
  } finally {
    await Promise.all([redis.zrem(probes, id), storage.delete(probeObject(id))]);
  }
}
