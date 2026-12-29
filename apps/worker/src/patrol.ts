import { randomUUID } from 'node:crypto';
import type { PrismaClient, TransactionalOutbox } from '@prisma/client';
import { reconcileLegacyDeadLetter } from '@campus-ai/api/worker';
import { TIMEOUT_PATROL_THRESHOLD_MS } from './queues.js';
import type { Consumer } from './consumer.js';

export class PatrolInterruptedError extends Error {
  constructor(readonly checked: number) {
    super('Patrol lease lost');
    this.name = 'PatrolInterruptedError';
  }
}

export async function patrol(
  db: PrismaClient,
  tenantId: string,
  owner: string,
  consumer: Consumer,
) {
  const token = randomUUID();
  const acquired =
    await db.$executeRaw`INSERT INTO "PatrolLease" ("tenantId",name,"leaseOwner","leaseToken","leaseExpiresAt")
    VALUES (${tenantId},'provider-timeout',${owner},${token}::uuid,timezone('UTC',NOW())+interval '60 seconds')
    ON CONFLICT ("tenantId",name) DO UPDATE SET "leaseOwner"=excluded."leaseOwner","leaseToken"=excluded."leaseToken",
    "leaseExpiresAt"=excluded."leaseExpiresAt" WHERE "PatrolLease"."leaseExpiresAt"<=timezone('UTC',NOW())`;
  if (!acquired) return { acquired: false, checked: 0 };
  let checked = 0;
  let completed = false;
  const renew = async () => {
    const owned = await db.$executeRaw`UPDATE "PatrolLease"
      SET "leaseExpiresAt"=timezone('UTC',clock_timestamp())+interval '60 seconds'
      WHERE "tenantId"=${tenantId} AND name='provider-timeout'
        AND "leaseToken"=${token}::uuid AND "leaseExpiresAt">timezone('UTC',clock_timestamp())`;
    if (!owned) throw new PatrolInterruptedError(checked);
  };
  const heartbeat = setInterval(() => {
    void renew().catch(() => console.error('Patrol lease renewal failed'));
  }, 20_000);
  try {
    const run = await db.reconciliationRun.create({ data: { tenantId, traceId: token } });
    const rows = await db.$queryRaw<
      { id: string }[]
    >`SELECT n.id FROM "NodeRun" n JOIN "WorkflowRun" r ON r.id=n."workflowRunId"
      WHERE n."tenantId"=${tenantId} AND n."isActiveAttempt" AND NOT n."accountingFinalized" AND NOT r."accountingFinalized"
      AND (n."settlementSubstatus"='NORMAL' OR n."conflictDetected") AND (n."nextRetryAt" IS NULL OR n."nextRetryAt"<=timezone('UTC',NOW()))
      AND (n.status='RETRY_WAIT' OR (
        r."enqueuedAt" <= timezone('UTC',NOW())-${TIMEOUT_PATROL_THRESHOLD_MS}::int * interval '1 millisecond'
        AND (n.status IN ('RUNNING','TRANSFERRING','UNKNOWN_TIMEOUT') OR (
          n.status='QUEUED' AND n."clientRequestKey" IS NULL AND n."logicalAttempt"=0 AND EXISTS (
            SELECT 1 FROM "TransactionalOutbox" o WHERE o."tenantId"=n."tenantId"
              AND (o.status='PUBLISHED' OR (o.status='DEAD_LETTER' AND o."enqueueUncertain"))
              AND ((o."eventType"='NODE_READY' AND o."aggregateId"=n.id) OR
                   (o."eventType"='WORKFLOW_QUEUED' AND o."aggregateId"=r.id AND o."payloadJson"->'nodeIds'->>0=n.id))
          )
        ))
      ))
      ORDER BY r."enqueuedAt",n.id`;
    for (const { id } of rows) {
      await renew();
      if (await consumer.execute(tenantId, id)) checked++;
    }
    const legacy = await db.$queryRaw<TransactionalOutbox[]>`SELECT o.* FROM "TransactionalOutbox" o
      JOIN "GenerationTask" t ON (t."tenantId", t.id) = (o."tenantId", o."aggregateId")
      WHERE o."tenantId"=${tenantId} AND o."aggregateType"='GenerationTask' AND o."eventType"='QUEUED'
      AND o.status='DEAD_LETTER' AND t.status IN ('QUEUED','RUNNING','TRANSFERRING','UNKNOWN_TIMEOUT')
      AND t."enqueuedAt" <= timezone('UTC',NOW())-${TIMEOUT_PATROL_THRESHOLD_MS}::int * interval '1 millisecond'
      ORDER BY t."enqueuedAt",o.id`;
    for (const event of legacy) {
      await renew();
      if (await db.$transaction((tx) => reconcileLegacyDeadLetter(tx, event))) checked++;
    }
    // The final node can outlive the lease. Release and mark complete in one statement
    // so a stale owner cannot acknowledge a successor's work, even on an empty scan.
    const marked = await db.$executeRaw`WITH released AS (
      DELETE FROM "PatrolLease" WHERE "tenantId"=${tenantId} AND name='provider-timeout'
        AND "leaseToken"=${token}::uuid AND "leaseExpiresAt">timezone('UTC',clock_timestamp())
      RETURNING "tenantId"
    )
    UPDATE "ReconciliationRun" r SET "completedAt"=timezone('UTC',clock_timestamp())
    FROM released WHERE r."tenantId"=released."tenantId" AND r.id=${run.id}`;
    if (!marked) throw new PatrolInterruptedError(checked);
    completed = true;
    return { acquired: true, checked };
  } finally {
    clearInterval(heartbeat);
    if (!completed) {
      await db.$executeRaw`DELETE FROM "PatrolLease" WHERE "tenantId"=${tenantId} AND name='provider-timeout' AND "leaseToken"=${token}::uuid`;
    }
  }
}
