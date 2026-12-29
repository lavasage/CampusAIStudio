import { Prisma, type PrismaClient } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ApiErrorSchema,
  MODEL_CATALOG,
  OpsMetricsSchema as metricsSchema,
} from '@campus-ai/shared';
import { denied, requireSession } from '../auth-edu/session.js';

// Aggregate unknown model IDs together in the database. Never reflect a provider-supplied value.
const modelName = Prisma.sql`CASE "modelId" ${Prisma.join(
  MODEL_CATALOG.map(({ id, name }) => Prisma.sql`WHEN ${id} THEN ${name}::text`),
  ' ',
)} ELSE '其他模型' END`;
function activeNodes(tenantId: string) {
  return Prisma.sql`SELECT "workflowRunId", "modelId", status,
    ("settlementSubstatus"='FEE_RECONCILIATION_REQUIRED' OR id IN (
      SELECT "nodeRunId" FROM "ReconciliationAlert"
      WHERE "tenantId"=${tenantId} AND "resolvedAt" IS NULL AND reason='DISPUTED_PROVIDER_CHARGE'
        AND "nodeRunId" IS NOT NULL
    )) AS review
    FROM "NodeRun" WHERE "tenantId"=${tenantId} AND "isActiveAttempt"`;
}

async function metrics(tx: Prisma.TransactionClient, tenantId: string) {
  // Completion time is an estimate including queueing, transfer and reconciliation.
  const [tasks] = await tx.$queryRaw<z.infer<typeof metricsSchema>['tasks'][]>`
    WITH nodes AS (${activeNodes(tenantId)}), runs AS (
      SELECT status, "accountingFinalized" AS completed,
        ("settlementSubstatus"='FEE_RECONCILIATION_REQUIRED' OR id IN
          (SELECT "workflowRunId" FROM nodes WHERE review)) AS review,
        GREATEST(0, EXTRACT(EPOCH FROM ("updatedAt" - "enqueuedAt")) * 1000) AS ms
      FROM "WorkflowRun" WHERE "tenantId"=${tenantId}
    )
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status='SUCCEEDED')::int AS succeeded,
      count(*) FILTER (WHERE status='FAILED')::int AS failed,
      count(*) FILTER (WHERE status='PARTIAL_SUCCEEDED')::int AS partial,
      count(*) FILTER (WHERE status='CANCELLED')::int AS cancelled,
      count(*) FILTER (WHERE status IN ('QUEUED','RUNNING','TRANSFERRING'))::int AS "inFlight",
      count(*) FILTER (WHERE status='UNKNOWN_TIMEOUT')::int AS unknown,
      count(*) FILTER (WHERE review)::int AS "feeReview",
      count(*) FILTER (WHERE completed)::int AS completed,
      round(avg(ms) FILTER (WHERE completed))::float8 AS "averageMs",
      (percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) FILTER (WHERE completed))::float8 AS "p95Ms"
    FROM runs`;
  const models = await tx.$queryRaw<z.infer<typeof metricsSchema>['models'][number][]>`
    WITH nodes AS (${activeNodes(tenantId)})
    SELECT ${modelName} AS model, count(*)::int AS total,
      count(*) FILTER (WHERE status='FAILED')::int AS failed,
      count(*) FILTER (WHERE status='UNKNOWN_TIMEOUT')::int AS unknown,
      count(*) FILTER (WHERE review)::int AS "feeReview"
    FROM nodes GROUP BY model ORDER BY total DESC, model`;
  const open = await tx.reconciliationAlert.count({ where: { tenantId, resolvedAt: null } });
  const deadLetters = await tx.transactionalOutbox.count({
    where: { tenantId, status: 'DEAD_LETTER' },
  });
  const storage = await tx.assetObject.aggregate({
    where: { tenantId },
    _count: true,
    _sum: { byteLength: true },
  });
  const now = Date.now() + 8 * 3600000;
  const day = (ago: number) => new Date(now - ago * 86400000).toISOString().slice(0, 10);
  const stats = await tx.verificationStat.findMany({
    where: { tenantId, channel: { in: ['SMS', 'EMAIL'] }, day: { gte: day(29), lte: day(0) } },
    select: {
      day: true,
      channel: true,
      simulated: true,
      requested: true,
      sent: true,
      providerErrors: true,
      timeouts: true,
      throttled: true,
      costMicros: true,
    },
    orderBy: [{ day: 'desc' }, { channel: 'asc' }, { simulated: 'asc' }],
  });
  const verification = stats.flatMap(({ channel, costMicros, ...row }) => {
    if (
      (channel !== 'SMS' && channel !== 'EMAIL') ||
      !metricsSchema.shape.verification.element.shape.day.safeParse(row.day).success
    )
      return [];
    const failed = row.providerErrors + row.timeouts + row.throttled;
    return [
      {
        ...row,
        channel,
        failed,
        pending: row.requested - row.sent - failed,
        costMicros: String(costMicros),
      } satisfies z.infer<typeof metricsSchema>['verification'][number],
    ];
  });
  return {
    tasks: tasks!,
    models,
    alerts: { open, deadLetters },
    storage: { count: storage._count, bytes: String(storage._sum.byteLength ?? 0) },
    verification,
  };
}

export function registerMetrics(instance: FastifyInstance, db: PrismaClient) {
  instance.withTypeProvider<ZodTypeProvider>().get(
    '/api/v1/ops/metrics',
    {
      schema: {
        tags: ['operations'],
        security: [{ cookieSession: [] }],
        querystring: z.object({}).strict(),
        response: {
          200: metricsSchema,
          400: ApiErrorSchema,
          401: ApiErrorSchema,
          403: ApiErrorSchema,
        },
      },
    },
    async (req) => {
      const actor = await requireSession(db, req.headers.cookie);
      if (actor.role !== 'PLATFORM_OPS') denied();
      return db.$transaction((tx) => metrics(tx, actor.tenantId), {
        isolationLevel: 'RepeatableRead',
      });
    },
  );
}
