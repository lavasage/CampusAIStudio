import { Prisma, type PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ApiErrorSchema,
  IdentifierSchema,
  IdResultSchema,
  IdempotencyHeadersSchema,
  OpenTicketSchema,
  OpsOverviewSchema,
  TicketDetailSchema,
  PatrolStatusSchema,
  type StorageAdapter,
} from '@campus-ai/shared';
import { denied, requireSession } from '../auth-edu/session.js';
import { appendAudit } from '../observability-audit/audit.js';
import { semesterView } from '../ledger/locks.js';
import { manualPatrolQueue } from './patrol-queue.js';

const ticketFields = { id: true, targetTaskId: true, status: true } as const;
const incidentFields = { id: true, status: true, settlementSubstatus: true } as const;
function incidentCondition(tenantId: string) {
  return Prisma.sql`r."tenantId"=${tenantId} AND (r.status IN ('FAILED','PARTIAL_SUCCEEDED','UNKNOWN_TIMEOUT')
    OR r."settlementSubstatus"='FEE_RECONCILIATION_REQUIRED' OR EXISTS (
      SELECT 1 FROM "NodeRun" n WHERE n."tenantId"=r."tenantId" AND n."workflowRunId"=r.id AND n."isActiveAttempt"
      AND (n."conflictDetected" OR n.status='UNKNOWN_TIMEOUT' OR n."settlementSubstatus"='FEE_RECONCILIATION_REQUIRED'))
    OR EXISTS (SELECT 1 FROM "TransactionalOutbox" o WHERE o."tenantId"=r."tenantId" AND o.status='DEAD_LETTER'
      AND (o."aggregateId"=r.id OR EXISTS (SELECT 1 FROM "NodeRun" n WHERE n."workflowRunId"=r.id AND n.id=o."aggregateId"))))`;
}
export function registerOpsRoutes(
  instance: FastifyInstance,
  db: PrismaClient,
  env: NodeJS.ProcessEnv,
  storage: StorageAdapter,
) {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const queue = manualPatrolQueue(env);
  let stopReading: (() => Promise<void>) | undefined;
  const startReading = async () => {
    stopReading ??= queue.watchStorage(db, storage);
  };
  app.addHook('onListen', startReading);
  // Embedded servers using inject() have no listening socket.
  if (env.WORKER_QUEUE_PREFIX) app.addHook('onReady', startReading);
  app.addHook('onClose', async () => {
    await stopReading?.();
    await queue.close();
  });
  const health = z.object({ ready: z.boolean() });
  function readiness(path: string, check: () => Promise<boolean>) {
    app.get(
      path,
      { schema: { tags: ['system'], response: { 200: health, 503: health } } },
      async (_req, reply) => {
        reply.header('cache-control', 'no-store');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([
            check(),
            new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), 3000);
            }),
          ]);
          if (result) return reply.code(200).send({ ready: true });
        } catch {
          return reply.code(503).send({ ready: false }); // Keep upstream details private.
        } finally {
          clearTimeout(timer);
        }
        return reply.code(503).send({ ready: false });
      },
    );
  }
  readiness('/ready', async () => {
    const [, ok] = await Promise.all([
      db.assignment.findFirst({ select: { manualSubmission: true } }),
      queue.ping(),
    ]);
    return ok;
  });
  readiness('/ready/worker', () => queue.generationReady(db));
  const base = '/api/v1/ops';
  const secured = { tags: ['operations'], security: [{ cookieSession: [] }] };
  const errors = {
    400: ApiErrorSchema,
    401: ApiErrorSchema,
    403: ApiErrorSchema,
    409: ApiErrorSchema,
  };
  async function operator(req: FastifyRequest) {
    const actor = await requireSession(db, req.headers.cookie);
    if (actor.role !== 'PLATFORM_OPS') denied();
    return actor;
  }
  app.get(
    base + '/overview',
    { schema: { ...secured, response: { 200: OpsOverviewSchema, ...errors } } },
    async (req) => {
      const { tenantId, userId } = await operator(req);
      return db.$transaction(
        async (tx) => {
          const terms = await tx.semesterBudget.findMany({
            where: { tenantId },
            select: { id: true },
            orderBy: { termCode: 'desc' },
          });
          const semesters = await Promise.all(
            terms.map(async (term) => {
              const s = await semesterView(tx, tenantId, term.id);
              return {
                ...s,
                totalPoolPoints: String(s.totalPoolPoints),
                regularAvailPoints: String(s.regularAvailPoints),
                reserveAvailPoints: String(s.reserveAvailPoints),
                exposurePoints: String(s.exposurePoints),
                allocatedPoints: String(s.allocatedPoints),
              };
            }),
          );
          const incidents = await tx.$queryRaw<
            z.infer<typeof OpsOverviewSchema>['incidents']
          >`SELECT r.id,r.status,r."settlementSubstatus" FROM "WorkflowRun" r WHERE ${incidentCondition(tenantId)} ORDER BY r."updatedAt" DESC,r.id`;
          const tickets = await tx.opsTicket.findMany({
            where: { tenantId, operatorId: userId, status: 'OPEN' },
            select: ticketFields,
            orderBy: { openedAt: 'desc' },
          });
          const deadLetters = await tx.transactionalOutbox.findMany({
            where: { tenantId, status: 'DEAD_LETTER' },
            select: { id: true, aggregateId: true, eventType: true, attempts: true },
            orderBy: { createdAt: 'desc' },
          });
          const fees = await tx.nodeRun.findMany({
            where: {
              tenantId,
              isActiveAttempt: true,
              settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
            },
            select: { id: true, workflowRunId: true, frozenPoints: true },
          });
          return {
            semesters,
            incidentCount: incidents.length,
            dlqCount: deadLetters.length,
            incidents,
            tickets,
            deadLetters,
            fees,
          };
        },
        { isolationLevel: 'RepeatableRead' },
      );
    },
  );
  app.post(
    base + '/tickets',
    {
      schema: { ...secured, body: OpenTicketSchema, response: { 200: IdResultSchema, ...errors } },
    },
    async (req) => {
      const { tenantId, userId } = await operator(req);
      const { targetTaskId, reason } = req.body;
      return db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<
          { id: string }[]
        >`SELECT r.id FROM "WorkflowRun" r WHERE r.id=${targetTaskId} AND ${incidentCondition(tenantId)} FOR UPDATE OF r`;
        if (!rows.length) denied();
        const where = { tenantId, operatorId: userId, targetTaskId };
        const existing = await tx.opsTicket.findFirst({
          where: { ...where, status: 'OPEN' },
          select: { id: true },
        });
        if (existing) return existing;
        const ticket = await tx.opsTicket.create({
          data: { ...where, reason },
          select: { id: true },
        });
        await appendAudit(tx, 'OPS_TICKET_OPENED', req.id, tenantId, userId, ticket.id);
        return ticket;
      });
    },
  );
  app.get(
    base + '/tickets/:ticketId',
    {
      schema: {
        ...secured,
        params: z.object({ ticketId: IdentifierSchema }),
        response: { 200: TicketDetailSchema, ...errors },
      },
    },
    async (req) => {
      const { tenantId, userId } = await operator(req);
      return db.$transaction(
        async (tx) => {
          const ticket = await tx.opsTicket.findFirst({
            where: { id: req.params.ticketId, tenantId, operatorId: userId, status: 'OPEN' },
            select: {
              ...ticketFields,
              target: {
                select: {
                  ...incidentFields,
                  nodes: {
                    where: { isActiveAttempt: true },
                    orderBy: { stepIndex: 'asc' },
                    select: {
                      id: true,
                      status: true,
                      logicalAttempt: true,
                      evidenceVersion: true,
                      settlementSubstatus: true,
                    },
                  },
                },
              },
            },
          });
          if (!ticket) denied();
          const { target, ...info } = ticket;
          const { nodes, ...run } = target;
          await appendAudit(tx, 'OPS_TICKET_READ', req.id, tenantId, userId, ticket.id);
          return { ...info, run, nodes };
        },
        { isolationLevel: 'RepeatableRead' },
      );
    },
  );
  app.post(
    base + '/patrols',
    {
      schema: {
        ...secured,
        headers: IdempotencyHeadersSchema,
        response: { 202: IdResultSchema, ...errors },
      },
    },
    async (req, reply) => {
      const actor = await operator(req);
      const result = await queue.submit(actor, req.headers['idempotency-key']);
      await appendAudit(
        db,
        'OPS_PATROL_REQUESTED',
        req.id,
        actor.tenantId,
        actor.userId,
        result.id,
      );
      return reply.code(202).send(result);
    },
  );
  app.get(
    base + '/patrols/:id',
    {
      schema: {
        ...secured,
        params: z.object({ id: IdentifierSchema }),
        response: { 200: PatrolStatusSchema, ...errors },
      },
    },
    async (req) => queue.status(await operator(req), req.params.id),
  );
}
