import { retentionDates } from './media.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  AllocationSchema,
  CampusRunSchema,
  DeliverySnapshotSchema,
  TeachingRosterSchema,
  TeacherOptionsSchema,
  ApiErrorSchema,
  AssignmentViewSchema,
  AssignmentLimitsSchema,
  BudgetControlSchema,
  CreateSpaceSchema,
  EntryIdSchema,
  FeeApprovalSchema,
  ExitResultSchema,
  GrantSchema,
  IdentifierSchema,
  IdempotencyHeadersSchema,
  IdResultSchema,
  InterventionSchema,
  LedgerQuerySchema,
  LedgerRowsSchema,
  MemberChangeSchema,
  PublishAssignmentSchema,
  ProviderDecisionSchema,
  ReasonSchema,
  ReserveAllocationSchema,
  ReversalSchema,
  RosterImportSchema,
  RosterResultSchema,
  RunAcceptedSchema,
  SemesterListSchema,
  SemesterViewSchema,
  SpaceListSchema,
  SubmissionViewSchema,
  SubmitRunSchema,
  SupplementViewSchema,
  type SessionUser,
  type StorageAdapter,
} from '@campus-ai/shared';
import { requireAction, spaceReadScope } from './access.js';
import type { Action, PolicyFactory, Resource } from './ability.js';
import { ApiError, denied, requireSession } from './session.js';
import { approveSupplement } from './education.js';
import { archiveSpace, createSpace, exitSpace, importRoster, teacherSpace } from './enrollment.js';
import { lockFundingSpace, semesterView, type Tx } from '../ledger/locks.js';
import { controlBudget, fundSpace } from '../ledger/space-funding.js';
import { adjustMember } from '../ledger/member-funds.js';
import { reverseEntry } from '../ledger/reversals.js';
import { auditRows, ledgerCsv } from '../ledger/audit.js';
import { admitRun, assignmentModels } from '../workflow/admission.js';
import { cancelRun, finalizeNode } from '../workflow/finalize.js';
import { readFeeDelivery } from '../workflow/fee-delivery.js';
import { reconcileNode } from '../workflow/reconcile.js';
import { registerSchoolControls } from './school-controls.js';
import { appendAudit } from '../observability-audit/audit.js';

export function registerLedgerRoutes(
  instance: FastifyInstance,
  db: PrismaClient,
  policyFor: PolicyFactory,
  storage: StorageAdapter,
) {
  registerSchoolControls(instance, db, policyFor);
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const errors = {
    400: ApiErrorSchema,
    401: ApiErrorSchema,
    403: ApiErrorSchema,
    409: ApiErrorSchema,
  };
  const secured = { security: [{ cookieSession: [] }] };
  const edu = { ...secured, tags: ['education'] };
  const ledger = { ...secured, tags: ['ledger'] };
  const id = IdentifierSchema;
  const space = z.object({ spaceId: id });
  const member = space.extend({ studentId: id });
  const semester = z.object({ semesterId: id });
  const mutation = { 200: IdResultSchema, ...errors };
  const optionalKey = IdempotencyHeadersSchema.partial();
  const base = '/api/v1';
  const spaces = base + '/spaces';
  const path = spaces + '/:spaceId';
  const run = base + '/workflows/runs';

  const transactionOptions = {
    isolationLevel: 'ReadCommitted',
    maxWait: 10_000,
    timeout: 15_000,
  } as const;
  async function authorize(req: FastifyRequest, action: Action, resource: Resource) {
    const actor = await requireSession(db, req.headers.cookie);
    requireAction(policyFor(actor.role), action, resource);
    return actor;
  }
  async function authorized<T>(
    req: FastifyRequest,
    action: Action,
    resource: Resource,
    work: (tx: Tx, actor: SessionUser) => Promise<T>,
  ) {
    const actor = await authorize(req, action, resource);
    return db.$transaction((tx) => work(tx, actor), {
      ...transactionOptions,
      isolationLevel: req.method === 'GET' ? 'RepeatableRead' : 'ReadCommitted',
    });
  }
  async function readableSpace(tx: Tx, actor: SessionUser, spaceId: string) {
    const [row] = await tx.$queryRaw<
      { status: 'ACTIVE' | 'ARCHIVED' }[]
    >`SELECT s.status FROM "Space" s WHERE s.id=${spaceId} AND s."tenantId"=${actor.tenantId} AND ${spaceReadScope(actor)}`;
    if (!row) denied();
    return row.status;
  }
  app.addContentTypeParser('text/csv', { parseAs: 'buffer' }, (_req, body, done) => {
    try {
      done(
        null,
        typeof body === 'string' ? body : new TextDecoder('utf-8', { fatal: true }).decode(body),
      );
    } catch {
      done(new ApiError(400, 'INVALID_UTF8'));
    }
  });

  app.get(
    base + '/semesters',
    { schema: { ...edu, response: { 200: SemesterListSchema, ...errors } } },
    (req) =>
      authorized(req, 'read', 'Space', (tx, actor) => {
        if (actor.role !== 'SCHOOL_ADMIN' && actor.role !== 'TEACHER') denied();
        return tx.semesterBudget.findMany({
          where: { tenantId: actor.tenantId },
          select: { id: true, termCode: true },
          orderBy: { termCode: 'desc' },
        });
      }),
  );
  app.get(
    base + '/semesters/:semesterId',
    { schema: { ...ledger, params: semester, response: { 200: SemesterViewSchema, ...errors } } },
    (req) =>
      authorized(req, 'manage', 'Ledger', async (tx, actor) => {
        if (actor.role !== 'SCHOOL_ADMIN') denied();
        const s = await semesterView(tx, actor.tenantId, req.params.semesterId);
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
  app.post(
    base + '/semesters/:semesterId/order-control',
    { schema: { ...ledger, params: semester, body: BudgetControlSchema, response: mutation } },
    (req) =>
      authorized(req, 'manage', 'Ledger', (tx, actor) =>
        controlBudget(tx, actor, req.params.semesterId, req.body.paused, req.body.reason, req.id),
      ),
  );
  app.get(spaces, { schema: { ...edu, response: { 200: SpaceListSchema, ...errors } } }, (req) =>
    authorized(
      req,
      'read',
      'Space',
      (tx, actor) =>
        tx.$queryRaw<
          z.infer<typeof SpaceListSchema>
        >`SELECT s.id,s."semesterId",s.type,s.name,s.status,u."displayName" AS "ownerName", ${actor.role === 'SCHOOL_ADMIN' ? Prisma.sql`s."ownerId" AS "ownerUserId",` : Prisma.empty}
          coalesce(s."ownerId"=${actor.userId} AND s.status='ACTIVE',false) AS "canManage"
          FROM "Space" s LEFT JOIN "User" u ON (u."tenantId",u.id)=(s."tenantId",s."ownerId")
        WHERE s."tenantId"=${actor.tenantId} AND ${spaceReadScope(actor)} ORDER BY s."createdAt",s.id`,
    ),
  );
  app.post(spaces, { schema: { ...edu, body: CreateSpaceSchema, response: mutation } }, (req) =>
    authorized(req, 'create', 'Space', (tx, actor) => createSpace(tx, actor, req.body, req.id)),
  );
  app.post(
    path + '/allocations',
    {
      schema: {
        ...ledger,
        params: space,
        headers: optionalKey,
        body: AllocationSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'manage', 'Ledger', async (tx, actor) =>
        fundSpace(
          tx,
          actor,
          await lockFundingSpace(tx, actor.tenantId, req.params.spaceId),
          'REGULAR',
          req.body.points,
          req.body.reason,
          req.id,
          req.headers['idempotency-key']
            ? JSON.stringify([
                'ALLOCATION',
                req.params.spaceId,
                actor.userId,
                req.headers['idempotency-key'],
              ])
            : undefined,
        ),
      ),
  );
  app.post(
    path + '/reserve-allocations',
    {
      schema: {
        ...ledger,
        params: space,
        headers: optionalKey,
        body: ReserveAllocationSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'manage', 'Ledger', async (tx, actor) => {
        const { points, evidence, requestId } = req.body;
        if (requestId)
          return approveSupplement(tx, actor, req.params.spaceId, requestId, req.id, {
            points,
            evidence,
          });
        return fundSpace(
          tx,
          actor,
          await lockFundingSpace(tx, actor.tenantId, req.params.spaceId),
          'RESERVE',
          points,
          evidence,
          req.id,
          req.headers['idempotency-key']
            ? JSON.stringify([
                'ALLOCATION',
                req.params.spaceId,
                actor.userId,
                req.headers['idempotency-key'],
              ])
            : undefined,
        );
      }),
  );
  app.get(
    path + '/supplements',
    {
      schema: {
        ...edu,
        params: space,
        response: { 200: z.array(SupplementViewSchema), ...errors },
      },
    },
    (req) =>
      authorized(req, 'read', 'Supplement', async (tx, actor) => {
        if (!['SCHOOL_ADMIN', 'TA', 'TEACHER'].includes(actor.role)) denied();
        await readableSpace(tx, actor, req.params.spaceId);
        return tx.budgetSupplementRequest.findMany({
          where: { tenantId: actor.tenantId, spaceId: req.params.spaceId },
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            registeredBy: true,
            responsibleTeacherId: true,
            requestedPoints: true,
            evidence: true,
            status: true,
            approvedBy: true,
            rejectionReason: true,
          },
        });
      }),
  );
  app.get(
    base + '/teachers',
    { schema: { ...edu, response: { 200: TeacherOptionsSchema, ...errors } } },
    (req) =>
      authorized(req, 'handover', 'Space', (tx, actor) => {
        if (actor.role !== 'SCHOOL_ADMIN') denied();
        return tx.user.findMany({
          where: { tenantId: actor.tenantId, role: 'TEACHER', status: 'ACTIVE' },
          select: { id: true, displayName: true, account: true },
          orderBy: { account: 'asc' },
        });
      }),
  );
  app.get(
    path + '/roster',
    { schema: { ...edu, params: space, response: { 200: TeachingRosterSchema, ...errors } } },
    (req) =>
      authorized(req, 'read', 'Roster', async (tx, actor) => {
        if (actor.role !== 'TA') denied();
        const rows = await tx.$queryRaw<
          z.infer<typeof TeachingRosterSchema>
        >`SELECT m."userId",u."displayName",m.status FROM "SpaceMember" m
        JOIN "Space" s ON (s."tenantId",s.id)=(m."tenantId",m."spaceId")
        JOIN "User" u ON (u."tenantId",u.id)=(m."tenantId",m."userId")
        WHERE s."tenantId"=${actor.tenantId} AND s.id=${req.params.spaceId} AND u.role='STUDENT' AND ${spaceReadScope(actor)} ORDER BY u."displayName"`;
        await readableSpace(tx, actor, req.params.spaceId);
        return rows;
      }),
  );
  app.post(
    path + '/roster/import',
    {
      schema: {
        ...edu,
        params: space,
        consumes: ['application/json', 'text/csv'],
        body: RosterImportSchema,
        response: { 200: RosterResultSchema, ...errors },
      },
    },
    (req) =>
      authorized(req, 'manage', 'Roster', (tx, actor) =>
        importRoster(tx, actor, req.params.spaceId, req.body, req.id),
      ),
  );
  for (const suffix of ['grant', 'grants']) {
    app.post(
      path + '/members/:studentId/' + suffix,
      {
        schema: {
          ...edu,
          params: member,
          headers: IdempotencyHeadersSchema,
          body: GrantSchema,
          response: mutation,
        },
      },
      (req) =>
        authorized(req, 'grant', 'Ledger', (tx, actor) => {
          if (actor.role !== 'TEACHER') denied();
          return adjustMember(
            tx,
            actor,
            req.params.spaceId,
            req.params.studentId,
            { action: 'GRANT', ...req.body },
            req.id,
            { requestKey: req.headers['idempotency-key'] },
          );
        }),
    );
  }
  app.post(
    path + '/members/:studentId/allowance',
    {
      schema: {
        ...ledger,
        params: member,
        headers: optionalKey,
        body: MemberChangeSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'grant', 'Ledger', (tx, actor) => {
        if (actor.role !== 'TEACHER') denied();
        return adjustMember(tx, actor, req.params.spaceId, req.params.studentId, req.body, req.id, {
          requestKey: req.headers['idempotency-key'],
        });
      }),
  );
  app.post(
    path + '/members/:studentId/interventions',
    {
      schema: {
        ...ledger,
        params: member,
        headers: IdempotencyHeadersSchema,
        body: InterventionSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'manage', 'Ledger', (tx, actor) => {
        if (actor.role !== 'SCHOOL_ADMIN') denied();
        return adjustMember(tx, actor, req.params.spaceId, req.params.studentId, req.body, req.id, {
          approver: req.body.approver,
          requestKey: req.headers['idempotency-key'],
        });
      }),
  );
  app.post(
    path + '/assignments',
    { schema: { ...edu, params: space, body: PublishAssignmentSchema, response: mutation } },
    (req) =>
      authorized(req, 'manage', 'Assignment', async (tx, actor) => {
        const spaceId = req.params.spaceId;
        await teacherSpace(tx, actor, spaceId);
        const allowedModelIds = assignmentModels(
          req.body.allowedModelIds,
          req.body.isClassroomMode,
        );
        const result = await tx.assignment.create({
          data: { ...req.body, allowedModelIds, spaceId, tenantId: actor.tenantId },
          select: { id: true },
        });
        await appendAudit(
          tx,
          'ASSIGNMENT_PUBLISHED',
          req.id,
          actor.tenantId,
          actor.userId,
          result.id,
        );
        return result;
      }),
  );
  app.get(
    path + '/assignments',
    {
      schema: {
        ...edu,
        params: space,
        response: { 200: z.array(AssignmentViewSchema), ...errors },
      },
    },
    (req) =>
      authorized(req, 'read', 'Assignment', async (tx, actor) => {
        await readableSpace(tx, actor, req.params.spaceId);
        const assignments = await tx.assignment.findMany({
          where: { tenantId: actor.tenantId, spaceId: req.params.spaceId },
          select: {
            id: true,
            title: true,
            requirements: true,
            manualSubmission: true,
            groupWork: true,
            dueAt: true,
            stage: true,
            limits: true,
            isOpen: true,
            isClassroomMode: true,
            allowedModelIds: true,
            billingUnit: true,
          },
          orderBy: { createdAt: 'desc' },
        });
        return assignments.map(({ dueAt, stage, limits, ...record }) => ({
          ...record,
          dueAt: dueAt?.toISOString() ?? null,
          stage: stage ?? undefined,
          limits: limits === null ? undefined : AssignmentLimitsSchema.parse(limits),
        }));
      }),
  );
  async function listSubmissions(tx: Tx, actor: SessionUser, spaceId: string) {
    const rows = await tx.submission.findMany({
      where: {
        tenantId: actor.tenantId,
        spaceId,
        ...(actor.role === 'STUDENT' ? { studentId: actor.userId } : {}),
      },
      orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        studentId: true,
        assignmentId: true,
        workflowRunId: true,
        submittedAt: true,
        review: {
          select: {
            version: true,
            reviewerId: true,
            score: true,
            comment: true,
            recommended: true,
          },
        },
      },
    });
    return rows.map(({ review, ...s }) => ({
      ...s,
      submittedAt: s.submittedAt.toISOString(),
      reviewVersion: review?.version ?? 0,
      review: review && {
        reviewerId: review.reviewerId,
        score: review.score,
        comment: review.comment,
        recommended: review.recommended,
      },
    }));
  }
  async function listRuns(tx: Tx, actor: SessionUser, spaceId: string, archived: boolean) {
    const archivedHistory = archived && actor.role === 'STUDENT';
    const runs = await tx.workflowRun.findMany({
      where: {
        ...(actor.role === 'TEACHER' && {
          OR: [{ assignment: { manualSubmission: false } }, { submissions: { some: {} } }],
        }),
        tenantId: actor.tenantId,
        spaceId,
        ...(actor.role === 'STUDENT' && { studentId: actor.userId }),
      },
      orderBy: [{ enqueuedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        studentId: true,
        assignmentId: true,
        status: true,
        billingUnit: true,
        accountingFinalized: true,
        _count: { select: { submissions: true } },
        frozenPoints: true,
        settledPoints: true,
        intentSnapshot: true,
        enqueuedAt: true,
        nodes: {
          where: { isActiveAttempt: true },
          orderBy: { stepIndex: 'asc' },
          select: {
            id: true,
            stepIndex: true,
            modelId: true,
            status: true,
            accountingFinalized: true,
            assets: {
              select: { id: true, contentType: true, byteLength: true, createdAt: true },
              orderBy: { id: 'asc' },
            },
          },
        },
      },
    });
    return runs.map(
      ({
        intentSnapshot,
        enqueuedAt,
        nodes,
        _count,
        accountingFinalized: orderFinalized,
        ...run
      }) => ({
        ...run,
        hasSubmission: _count.submissions > 0,
        enqueuedAt: enqueuedAt.toISOString(),
        prompt: z.object({ prompt: z.string() }).safeParse(intentSnapshot).data?.prompt ?? '',
        nodes: nodes.map(({ assets, accountingFinalized, ...node }) => ({
          ...node,
          assets:
            node.status === 'SUCCEEDED' &&
            (!archivedHistory || accountingFinalized) &&
            (run.billingUnit === 'PER_STEP' ||
              (run.status === 'SUCCEEDED' &&
                (actor.role !== 'STUDENT' || (orderFinalized && accountingFinalized)) &&
                node.id === nodes.at(-1)?.id))
              ? assets.map(({ createdAt, ...a }) => ({
                  ...a,
                  byteLength: String(a.byteLength),
                  ...retentionDates(createdAt),
                }))
              : [],
        })),
      }),
    );
  }
  app.get(
    path + '/submissions',
    {
      schema: { ...edu, params: space, response: { 200: SubmissionViewSchema.array(), ...errors } },
    },
    (req) =>
      authorized(req, 'read', 'Submission', async (tx, actor) => {
        if (actor.role !== 'TEACHER' && actor.role !== 'STUDENT') denied();
        await readableSpace(tx, actor, req.params.spaceId);
        return listSubmissions(tx, actor, req.params.spaceId);
      }),
  );
  app.get(
    path + '/runs',
    { schema: { ...edu, params: space, response: { 200: CampusRunSchema.array(), ...errors } } },
    (req) =>
      authorized(req, 'read', 'WorkflowRun', async (tx, actor) => {
        if (actor.role !== 'TEACHER' && actor.role !== 'STUDENT') denied();
        const { spaceId } = req.params;
        const status = await readableSpace(tx, actor, spaceId);
        return listRuns(tx, actor, spaceId, status === 'ARCHIVED');
      }),
  );
  app.get(
    path + '/deliveries',
    { schema: { ...edu, params: space, response: { 200: DeliverySnapshotSchema, ...errors } } },
    (req) =>
      authorized(req, 'read', 'WorkflowRun', async (tx, actor) => {
        if (actor.role !== 'TEACHER' && actor.role !== 'STUDENT') denied();
        requireAction(policyFor(actor.role), 'read', 'Submission');
        const { spaceId } = req.params;
        // All three queries share the GET route's RepeatableRead snapshot.
        const status = await readableSpace(tx, actor, spaceId);
        const runs = await listRuns(tx, actor, spaceId, status === 'ARCHIVED');
        const submissions = await listSubmissions(tx, actor, spaceId);
        return { runs, submissions };
      }),
  );
  app.post(
    run,
    {
      schema: {
        ...edu,
        body: SubmitRunSchema,
        headers: IdempotencyHeadersSchema,
        response: { 202: RunAcceptedSchema, ...errors },
      },
    },
    async (req, reply) =>
      reply
        .code(202)
        .send(
          await authorized(req, 'submit', 'WorkflowRun', (tx, actor) =>
            admitRun(
              tx,
              actor,
              { kind: 'submit', input: req.body },
              req.headers['idempotency-key'],
              req.id,
            ),
          ),
        ),
  );
  app.post(
    base + '/ops/tickets/:ticketId/nodes/:nodeId/reconcile',
    {
      schema: {
        ...ledger,
        params: z.object({ ticketId: id, nodeId: id }),
        body: ProviderDecisionSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'reconcile', 'OpsTicket', (tx, actor) =>
        reconcileNode(tx, actor, req.params.ticketId, req.params.nodeId, req.body, req.id),
      ),
  );
  app.post(
    run + '/:runId/cancel',
    { schema: { ...edu, params: z.object({ runId: id }), response: mutation } },
    (req) =>
      authorized(req, 'submit', 'WorkflowRun', (tx, actor) =>
        cancelRun(tx, actor, req.params.runId, req.id),
      ),
  );
  app.post(
    run + '/:runId/rerun',
    {
      schema: {
        ...edu,
        params: z.object({ runId: id }),
        body: space.strict(),
        headers: IdempotencyHeadersSchema,
        response: { 202: RunAcceptedSchema, ...errors },
      },
    },
    async (req, reply) =>
      reply
        .code(202)
        .send(
          await authorized(req, 'submit', 'WorkflowRun', (tx, actor) =>
            admitRun(
              tx,
              actor,
              { kind: 'rerun', spaceId: req.body.spaceId, runId: req.params.runId },
              req.headers['idempotency-key'],
              req.id,
            ),
          ),
        ),
  );
  app.post(
    path + '/exit',
    { schema: { ...edu, params: space, response: { 200: ExitResultSchema, ...errors } } },
    (req) =>
      authorized(req, 'exit', 'Space', (tx, actor) =>
        exitSpace(tx, actor, req.params.spaceId, req.id),
      ),
  );
  app.post(
    path + '/archive',
    { schema: { ...ledger, params: space, body: ReasonSchema, response: mutation } },
    (req) =>
      authorized(req, 'close', 'Space', (tx, actor) =>
        archiveSpace(tx, actor, req.params.spaceId, req.body.reason, req.id),
      ),
  );
  app.post(
    run + '/:runId/nodes/:nodeId/fee-approval',
    {
      schema: {
        ...ledger,
        params: z.object({ runId: id, nodeId: id }),
        body: FeeApprovalSchema,
        response: mutation,
      },
    },
    async (req) => {
      const actor = await authorize(req, 'manage', 'Ledger');
      if (actor.role !== 'SCHOOL_ADMIN') denied();
      const delivery = await readFeeDelivery(
        db,
        storage,
        actor.tenantId,
        req.params.runId,
        req.params.nodeId,
      );
      return db.$transaction(async (tx) => {
        const result = await finalizeNode(tx, {
          tenantId: actor.tenantId,
          ...req.params,
          traceId: req.id,
          evidence: 'VERIFIED_DELIVERY',
          feeApproval: { actor, ...req.body, delivery },
        });
        if (!result.posted && result.disposition !== 'ALREADY_APPROVED')
          throw new ApiError(409, 'FEE_NOT_FINALIZED');
        return { id: req.params.runId };
      }, transactionOptions);
    },
  );
  app.post(
    base + '/ledger/:entryId/reversals',
    {
      schema: {
        ...ledger,
        params: z.object({ entryId: EntryIdSchema }),
        body: ReversalSchema,
        response: mutation,
      },
    },
    (req) =>
      authorized(req, 'manage', 'Ledger', (tx, actor) =>
        reverseEntry(tx, actor, BigInt(req.params.entryId), req.body, req.id),
      ),
  );
  app.get(
    base + '/ledger',
    {
      schema: {
        ...ledger,
        querystring: LedgerQuerySchema,
        response: { 200: LedgerRowsSchema, ...errors },
      },
    },
    (req) =>
      authorized(req, 'read', 'Ledger', async (tx, actor) => {
        const rows = await auditRows(tx, actor, req.query);
        if (actor.role === 'PLATFORM_OPS')
          await appendAudit(
            tx,
            'OPS_LEDGER_READ',
            req.id,
            actor.tenantId,
            actor.userId,
            req.query.taskId,
          );
        return rows;
      }),
  );
  app.get(
    base + '/ledger/export.csv',
    {
      schema: {
        ...ledger,
        querystring: LedgerQuerySchema,
        response: { 200: z.string(), ...errors },
      },
    },
    async (req, reply) => {
      const rows = await authorized(req, 'export', 'Ledger', async (tx, actor) => {
        if (actor.role !== 'SCHOOL_ADMIN') denied();
        const data = await auditRows(tx, actor, req.query);
        await appendAudit(
          tx,
          'LEDGER_EXPORTED',
          req.id,
          actor.tenantId,
          actor.userId,
          req.query.spaceId,
        );
        return data;
      });
      return reply
        .type('text/csv; charset=utf-8')
        .header('content-disposition', 'attachment; filename="ledger.csv"')
        .send(ledgerCsv(rows));
    },
  );
}
