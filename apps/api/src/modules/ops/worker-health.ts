import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { RedisClient } from 'bullmq';
import type { StorageAdapter } from '@campus-ai/shared';

export const generationQueueName = 'campus-ai-generation';
export const workerLeaseMs = 5000;
export const probeObject = (id: string) => 'health/' + id;

// Both sides observe the actual database and its clock. Neither connection
// credentials nor a caller-supplied schema name belong in a Redis key.
export async function workerHeartbeat(db: PrismaClient, prefix: string) {
  const [row] = await db.$queryRaw<{ identity: string; now: number }[]>`
    SELECT json_build_array(inet_server_addr(), inet_server_port(), current_database(),
      current_schema(), '"TransactionalOutbox"'::regclass::oid)::text AS identity,
      floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`;
  if (!row) throw new Error('Worker database unavailable');
  const identity = createHash('sha256').update(row.identity).digest('hex');
  const queue = prefix + ':' + generationQueueName;
  return { key: queue + ':health:' + identity, meta: queue + ':meta', now: row.now };
}

// The API sees only random probe IDs, never a caller-supplied object path.
// Return the digest of bytes read with the same adapter that serves students.
export function storageReader(
  db: PrismaClient,
  prefix: string,
  storage: StorageAdapter,
  connection: () => Promise<RedisClient>,
) {
  const reader = randomUUID();
  let key: string | undefined;
  let pending: Promise<void> | undefined;
  let failed = false;
  async function inspect() {
    const identity = await workerHeartbeat(db, prefix);
    const client = await connection();
    key = identity.key + ':readers';
    await client
      .multi()
      .runCommand('zremrangebyscore', [key, '-inf', identity.now])
      .runCommand('zadd', [key, identity.now + workerLeaseMs, reader])
      .runCommand('pexpire', [key, workerLeaseMs])
      .exec();
    const probes = await client.zrange(identity.key + ':probes', 0, 31);
    await Promise.all(
      probes.map(async (id) => {
        if (!/^[a-f0-9-]{36}$/.test(id)) return;
        const reply = identity.key + ':proof:' + id + ':' + reader;
        if (await client.get(reply)) return;
        const result = await storage.verifyObject(probeObject(id));
        await client.set(reply, result.readable ? result.sha256 : 'missing', { PX: workerLeaseMs });
      }),
    );
  }
  const timer = setInterval(() => {
    // A failed read or a stalled API cannot acknowledge a new challenge.
    if (!pending)
      pending = inspect()
        .then(() => {
          failed = false;
        })
        .catch(() => {
          if (!failed) console.error('[campus-ai-api] storage reader unavailable');
          failed = true;
        })
        .finally(() => {
          pending = undefined;
        });
  }, 500);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await pending;
    if (key)
      await connection()
        .then((c) => c.runCommand('zrem', [key, reader]))
        .catch(() => {
          // The reader lease expires even when Redis disconnects during shutdown.
        });
  };
}
