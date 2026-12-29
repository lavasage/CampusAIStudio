import type { Prisma, PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ApiErrorSchema,
  IdentifierSchema as id,
  RunStatusSchema,
  type SessionUser,
} from '@campus-ai/shared';
import { denied, requireSession } from '../auth-edu/session.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { appendAudit } from '../observability-audit/audit.js';

const detail = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((text) => !text.includes('\0'));
const date = z.string().datetime();
const points = z.number().int().nonnegative();
const view = z
  .object({
    id,
    runId: id,
    spaceId: id,
    reason: detail,
    status: z.enum(['OPEN', 'ACCEPTED', 'RESOLVED']),
    result: detail.nullable(),
    createdAt: date,
    acceptedAt: date.nullable(),
    resolvedAt: date.nullable(),
    runStatus: RunStatusSchema,
    frozenPoints: points,
    settledPoints: points,
    releasedPoints: points,
    feeReview: z.boolean(),
    feeNodeIds: z.array(id),
  })
  .strict();
const fields = {
  id: true,
  runId: true,
  reason: true,
  status: true,
  result: true,
  createdAt: true,
  acceptedAt: true,
  resolvedAt: true,
  run: {
    select: {
      spaceId: true,
      status: true,
      accountingFinalized: true,
      settlementSubstatus: true,
      frozenPoints: true,
      settledPoints: true,
      releasedPoints: true,
      nodes: {
        where: { isActiveAttempt: true },
        orderBy: { stepIndex: 'asc' },
        select: {
          id: true,
          settlementSubstatus: true,
          conflictDetected: true,
          status: true,
          accountingFinalized: true,
          alerts: {
            where: { reason: 'DISPUTED_PROVIDER_CHARGE', resolvedAt: null },
            select: { id: true },
            take: 1,
          },
        },
      },
    },
  },
} satisfies Prisma.BillingAppealSelect;
type Row = Prisma.BillingAppealGetPayload<{ select: typeof fields }>;

function present({ run, createdAt, acceptedAt, resolvedAt, ...ticket }: Row, actor: SessionUser) {
  const {
    nodes,
    settlementSubstatus,
    status,
    spaceId,
    frozenPoints,
    settledPoints,
    releasedPoints,
  } = run;
  const approvals = nodes.filter(
    (n) =>
      n.settlementSubstatus === 'FEE_RECONCILIATION_REQUIRED' &&
      !n.accountingFinalized &&
      !n.conflictDetected,
  );
  const feeReview =
    settlementSubstatus === 'FEE_RECONCILIATION_REQUIRED' ||
    status === 'UNKNOWN_TIMEOUT' ||
    nodes.some(
      (n) =>
        n.conflictDetected ||
        n.status === 'UNKNOWN_TIMEOUT' ||
        n.alerts.length > 0 ||
        n.settlementSubstatus === 'FEE_RECONCILIATION_REQUIRED',
    );
  return {
    ...ticket,
    spaceId,
    frozenPoints,
    settledPoints,
    releasedPoints,
    runStatus: status,
    feeReview,
    feeNodeIds: actor.role === 'SCHOOL_ADMIN' ? approvals.map((n) => n.id) : [],
    createdAt: createdAt.toISOString(),
    acceptedAt: acceptedAt?.toISOString() ?? null,
    resolvedAt: resolvedAt?.toISOString() ?? null,
  };
}

function scope(actor: SessionUser): Prisma.WorkflowRunWhereInput {
  const { tenantId, userId } = actor;
  if (actor.role === 'SCHOOL_ADMIN') return { tenantId };
  if (actor.role !== 'STUDENT') denied();
  return {
    tenantId,
    studentId: userId,
    member: { userId, status: { in: ['ACTIVE', 'ARCHIVED'] } },
  };
}

// Serialize ticket transitions on the same parent locked by settlement.
// No writes to operational tickets, assets, budgets, wallets or payment receipts.
async function lockOrder(tx: Tx, actor: SessionUser, runId: string) {
  const tenantId = actor.tenantId;
  const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "WorkflowRun"
    WHERE "tenantId"=${tenantId} AND id=${runId}
    AND (${actor.role === 'SCHOOL_ADMIN'} OR "studentId"=${actor.userId}) FOR UPDATE`;
  if (
    !locked ||
    !(await tx.workflowRun.findFirst({
      where: { ...scope(actor), id: runId },
      select: { id: true },
    }))
  )
    denied();
}

async function decide(
  tx: Tx,
  actor: SessionUser,
  appealId: string,
  traceId: string,
  result?: string,
) {
  const tenantId = actor.tenantId;
  const where = { id: appealId, tenantId };
  const found = await tx.billingAppeal.findFirst({ where, select: { runId: true } });
  if (!found) denied();
  await lockOrder(tx, actor, found.runId);
  const row = await tx.billingAppeal.findFirstOrThrow({ where, select: fields });
  const current = present(row, actor);
  if (result === undefined) {
    if (row.status !== 'OPEN') return current;
  } else {
    if (row.status === 'OPEN') conflict('APPEAL_NOT_ACCEPTED');
    if (row.status === 'RESOLVED') {
      if (row.result !== result) conflict('APPEAL_RESOLVED');
      return current;
    }
    if (!row.run.accountingFinalized || row.run.frozenPoints || current.feeReview)
      conflict('FEE_REVIEW_PENDING');
  }
  const updated = await tx.billingAppeal.update({
    where,
    data:
      result === undefined
        ? { status: 'ACCEPTED', acceptedAt: new Date(), acceptedBy: actor.userId }
        : { status: 'RESOLVED', resolvedAt: new Date(), resolvedBy: actor.userId, result },
    select: fields,
  });
  await appendAudit(
    tx,
    result === undefined ? 'APPEAL_ACCEPTED' : 'APPEAL_RESOLVED',
    traceId,
    tenantId,
    actor.userId,
    appealId,
  );
  return present(updated, actor);
}

export function registerAppeals(instance: FastifyInstance, db: PrismaClient) {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const path = '/api/v1/appeals';
  const secured = { tags: ['appeals'], security: [{ cookieSession: [] }] };
  const errors = {
    400: ApiErrorSchema,
    401: ApiErrorSchema,
    403: ApiErrorSchema,
    409: ApiErrorSchema,
  };
  const mutation = { ...secured, response: { 200: view, ...errors } };
  const params = z.object({ id });
  async function who(req: FastifyRequest, role?: 'STUDENT' | 'SCHOOL_ADMIN') {
    const actor = await requireSession(db, req.headers.cookie);
    if (role ? actor.role !== role : actor.role !== 'SCHOOL_ADMIN' && actor.role !== 'STUDENT')
      denied();
    return actor;
  }
  app.get(
    path,
    {
      schema: {
        ...secured,
        querystring: z.object({ spaceId: id.optional() }).strict(),
        response: { 200: z.array(view), ...errors },
      },
    },
    async (req) => {
      const actor = await who(req);
      const rows = await db.$transaction(
        (tx) =>
          tx.billingAppeal.findMany({
            where: {
              tenantId: actor.tenantId,
              run: { ...scope(actor), spaceId: req.query.spaceId },
            },
            select: fields,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          }),
        { isolationLevel: 'RepeatableRead' },
      );
      return rows.map((row) => present(row, actor));
    },
  );
  app.post(
    path,
    { schema: { ...mutation, body: z.object({ runId: id, reason: detail }).strict() } },
    async (req) => {
      const actor = await who(req, 'STUDENT');
      const { tenantId, userId } = actor;
      const { runId, reason } = req.body;
      return db.$transaction(async (tx) => {
        await lockOrder(tx, actor, runId);
        const previous = await tx.billingAppeal.findUnique({
          where: { tenantId_runId: { tenantId, runId } },
          select: fields,
        });
        if (previous) {
          if (previous.reason !== reason) conflict('APPEAL_EXISTS');
          return present(previous, actor);
        }
        const row = await tx.billingAppeal.create({
          data: { tenantId, runId, reason },
          select: fields,
        });
        await appendAudit(tx, 'APPEAL_OPENED', req.id, tenantId, userId, row.id);
        return present(row, actor);
      });
    },
  );
  app.post(
    path + '/:id/accept',
    { schema: { ...mutation, params, body: z.object({}).strict() } },
    async (req) => {
      const actor = await who(req, 'SCHOOL_ADMIN');
      return db.$transaction((tx) => decide(tx, actor, req.params.id, req.id));
    },
  );
  app.post(
    path + '/:id/resolve',
    { schema: { ...mutation, params, body: z.object({ result: detail }).strict() } },
    async (req) => {
      const actor = await who(req, 'SCHOOL_ADMIN');
      return db.$transaction((tx) => decide(tx, actor, req.params.id, req.id, req.body.result));
    },
  );
}
