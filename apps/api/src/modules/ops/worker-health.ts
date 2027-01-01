import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { RedisClient } from 'bullmq';
import type { StorageAdapter } from '@campus-ai/shared';
import { matchesSource, type TransferUnit } from '../workflow/execution.js';

export const generationQueueName = 'campus-ai-generation';
export const workerLeaseMs = 5000;
export const deliveryCheckMs = 30_000;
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

// Only trust keys in the database for a live transfer. A probe alone cannot
// detect a denied prefix or corrupted student object on one API replica.
async function canDeliver(db: PrismaClient, storage: StorageAdapter, nodeId: string) {
  const node = await db.nodeRun.findFirst({
    where: {
      id: nodeId,
      isActiveAttempt: true,
      status: 'TRANSFERRING',
      accountingFinalized: false,
      workerLeaseOwner: { not: null },
    },
    select: { transferPlan: true },
  });
  const plan = node?.transferPlan as unknown as TransferUnit[] | null;
  if (!Array.isArray(plan) || !plan.length) return false;
  for (const unit of plan)
    if (!matchesSource(await storage.verifyObject(unit.key), unit)) return false;
  return true;
}

// The API sees only probe and node IDs, never a caller-supplied object path.
export function storageReader(
  db: PrismaClient,
  prefix: string,
  storage: StorageAdapter,
  connection: () => Promise<RedisClient>,
) {
  const reader = randomUUID();
  let key: string | undefined;
  let pending: Promise<void> | undefined;
  const reading = new Map<string, Promise<void>>();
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
    // Keep registering while reading large assets. Bound the number of
    // simultaneous verifications and never start the same read twice.
    for (const challenge of probes) {
      if (reading.size >= 4) break;
      if (reading.has(challenge) || !/^[a-f0-9-]{36}(:[a-zA-Z0-9_-]{1,128})?$/.test(challenge))
        continue;
      const [id, nodeId] = challenge.split(':');
      const reply = identity.key + ':proof:' + challenge + ':' + reader;
      if (await client.get(reply)) continue;
      const verify = async () => {
        const result = await storage.verifyObject(probeObject(id!));
        const ok = result.readable && (!nodeId || (await canDeliver(db, storage, nodeId)));
        await client.set(reply, ok ? result.sha256 : 'missing', { PX: deliveryCheckMs });
      };
      reading.set(
        challenge,
        verify()
          .catch(() =>
            client.set(reply, 'missing', { PX: deliveryCheckMs }).then(
              () => undefined,
              () => undefined,
            ),
          )
          .finally(() => reading.delete(challenge)),
      );
    }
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
    await Promise.all(reading.values());
    if (key)
      await connection()
        .then((c) => c.runCommand('zrem', [key, reader]))
        .catch(() => {
          // The reader lease expires even when Redis disconnects during shutdown.
        });
  };
}
