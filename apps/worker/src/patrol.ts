import { randomUUID } from 'node:crypto';
import type { PrismaClient, TransactionalOutbox } from '@prisma/client';
import { reconcileLegacyDeadLetter } from '@campus-ai/api/worker';
import { TIMEOUT_PATROL_THRESHOLD_MS } from './queues.js';
import type { Consumer } from './consumer.js';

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
  const run = await db.reconciliationRun.create({ data: { tenantId, traceId: token } });
  let checked = 0;
  const renew =
    () => db.$executeRaw`UPDATE "PatrolLease" SET "leaseExpiresAt"=timezone('UTC',NOW())+interval '60 seconds'
    WHERE "tenantId"=${tenantId} AND name='provider-timeout' AND "leaseToken"=${token}::uuid AND "leaseExpiresAt">timezone('UTC',NOW())`;
  const heartbeat = setInterval(() => {
    void renew().catch((error) => console.error('Patrol lease renewal', error));
  }, 20_000);
  try {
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
      if (!(await renew())) break;
      if (await consumer.execute(tenantId, id)) checked++;
    }
    const legacy = await db.$queryRaw<TransactionalOutbox[]>`SELECT o.* FROM "TransactionalOutbox" o
      JOIN "GenerationTask" t ON (t."tenantId", t.id) = (o."tenantId", o."aggregateId")
      WHERE o."tenantId"=${tenantId} AND o."aggregateType"='GenerationTask' AND o."eventType"='QUEUED'
      AND o.status='DEAD_LETTER' AND t.status IN ('QUEUED','RUNNING','TRANSFERRING','UNKNOWN_TIMEOUT')
      AND t."enqueuedAt" <= timezone('UTC',NOW())-${TIMEOUT_PATROL_THRESHOLD_MS}::int * interval '1 millisecond'
      ORDER BY t."enqueuedAt",o.id`;
    for (const event of legacy) {
      if (!(await renew())) break;
      if (await db.$transaction((tx) => reconcileLegacyDeadLetter(tx, event))) checked++;
    }
    await db.reconciliationRun.update({ where: { id: run.id }, data: { completedAt: new Date() } });
    return { acquired: true, checked };
  } finally {
    clearInterval(heartbeat);
    await db.$executeRaw`DELETE FROM "PatrolLease" WHERE "tenantId"=${tenantId} AND name='provider-timeout' AND "leaseToken"=${token}::uuid`;
  }
}
