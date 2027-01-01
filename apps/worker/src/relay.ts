import { Prisma, type PrismaClient, type TransactionalOutbox } from '@prisma/client';
import type { Queue } from 'bullmq';
import { finalizeNode, reconcileLegacyDeadLetter } from '@campus-ai/api/worker';
import { DEFAULT_JOB_OPTIONS } from './queues.js';

type Tx = Prisma.TransactionClient;
export type LeasedEvent = TransactionalOutbox & { leaseToken: string };
export type Publisher = (event: LeasedEvent) => Promise<unknown>;
export class NotEnqueued extends Error {}
export function publisher(queue: Queue): Publisher {
  return async (event) => {
    if (!['WORKFLOW_QUEUED', 'NODE_READY', 'PROVIDER_CALLBACK_RECEIVED'].includes(event.eventType))
      throw new NotEnqueued('Unsupported outbox event ' + event.eventType);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const client = await Promise.race([
        queue.client,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Redis connection timeout')), 2000);
        }),
      ]);
      if (client.status !== 'ready') throw new Error('Redis disconnected');
    } catch {
      throw new NotEnqueued('Redis unavailable before add');
    } finally {
      clearTimeout(timer);
    }
    const payload = event.payloadJson as { priority?: number };
    return queue.add(
      event.eventType,
      { outboxId: event.id, traceId: event.traceId },
      {
        ...DEFAULT_JOB_OPTIONS,
        jobId: event.id,
        priority: (payload.priority ?? 0) + 1,
      },
    );
  };
}
export function claimOutbox(tx: Tx, owner: string, limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new RangeError('Invalid relay batch');
  return tx.$queryRaw<LeasedEvent[]>`WITH candidates AS (
    SELECT id FROM "TransactionalOutbox" WHERE status='PENDING' AND "availableAt"<=timezone('UTC',NOW())
      AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt"<=timezone('UTC',NOW()))
    ORDER BY "availableAt",id LIMIT ${limit} FOR UPDATE SKIP LOCKED
  ) UPDATE "TransactionalOutbox" o SET "leaseOwner"=${owner}, "leaseToken"=gen_random_uuid(),
    "enqueueUncertain"=o."enqueueUncertain" OR o."leaseToken" IS NOT NULL,
    "leaseExpiresAt"=timezone('UTC',NOW())+interval '30 seconds'
    FROM candidates WHERE o.id=candidates.id RETURNING o.*`;
}
export function eventNode(event: TransactionalOutbox) {
  const p = event.payloadJson as { nodeId?: string; nodeIds?: string[] };
  switch (event.eventType) {
    case 'WORKFLOW_QUEUED':
      return p.nodeIds?.[0];
    case 'NODE_READY':
      return event.aggregateId;
    case 'PROVIDER_CALLBACK_RECEIVED':
      return p.nodeId;
  }
}
function leaseGuard(row: LeasedEvent) {
  return Prisma.sql`id=${row.id} AND status='PENDING' AND "leaseToken"=${row.leaseToken}::uuid AND "leaseExpiresAt">timezone('UTC',NOW())`;
}
export function published(db: PrismaClient, row: LeasedEvent) {
  return db.$executeRaw`UPDATE "TransactionalOutbox" SET status='PUBLISHED',"publishedAt"=timezone('UTC',NOW()),
    "leaseOwner"=NULL,"leaseToken"=NULL,"leaseExpiresAt"=NULL WHERE ${leaseGuard(row)}`;
}
export async function deliveryFailed(db: PrismaClient, row: LeasedEvent, error: unknown) {
  const uncertain = !(error instanceof NotEnqueued);
  const message = error instanceof Error ? error.message.slice(0, 240) : 'Queue delivery error';
  return db.$transaction(async (tx) => {
    const [event] = await tx.$queryRaw<TransactionalOutbox[]>`UPDATE "TransactionalOutbox" SET
      status=CASE WHEN attempts+1>=5 THEN 'DEAD_LETTER'::"OutboxStatus" ELSE 'PENDING'::"OutboxStatus" END,
      "availableAt"=timezone('UTC',NOW())+interval '1 second' * (1 << least(attempts,6)), attempts=attempts+1,
      "enqueueUncertain"="enqueueUncertain" OR ${uncertain}, "lastError"=${message},
      "leaseToken"=NULL,"leaseExpiresAt"=NULL,"leaseOwner"=NULL WHERE ${leaseGuard(row)} RETURNING *`;
    if (!event || event.status !== 'DEAD_LETTER') return event ? 1 : 0;
    if (await reconcileLegacyDeadLetter(tx, event)) return 1;
    const nodeId = eventNode(event);
    const node = nodeId
      ? await tx.nodeRun.findFirst({ where: { tenantId: event.tenantId, id: nodeId } })
      : null;
    const traceId = event.traceId ?? event.id;
    let reason = 'DEAD_LETTER_VERIFY_UPSTREAM';
    if (!event.enqueueUncertain && node && event.eventType !== 'PROVIDER_CALLBACK_RECEIVED') {
      const outcome = await finalizeNode(tx, {
        tenantId: node.tenantId,
        runId: node.workflowRunId,
        nodeId: node.id,
        traceId,
        evidence: 'CONFIRMED_FAILURE',
        onlyUnsubmitted: true,
      });
      if (outcome.posted) reason = 'DEAD_LETTER_NOT_ENQUEUED_RELEASED';
    }
    await tx.reconciliationAlert.create({
      data: {
        tenantId: event.tenantId,
        nodeRunId: node?.id,
        traceId,
        reason: reason + ' ' + event.id,
      },
    });
    return 1;
  });
}
export async function relayBatch(db: PrismaClient, owner: string, send: Publisher) {
  const events = await db.$transaction((tx) => claimOutbox(tx, owner));
  let delivered = 0;
  async function deliver(row: LeasedEvent) {
    try {
      await send(row);
    } catch (error) {
      await deliveryFailed(db, row, error);
      return;
    }
    if (await published(db, row)) delivered++;
  }
  for (let start = 0; start < events.length; start += 10)
    await Promise.all(events.slice(start, start + 10).map(deliver));
  return { claimed: events.length, delivered };
}

export async function relayOnce(db: PrismaClient, owner: string, send: Publisher) {
  return (await relayBatch(db, owner, send)).claimed;
}
