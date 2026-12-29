import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

export const generationQueueName = 'campus-ai-generation';
export const workerLeaseMs = 5000;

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
