import { registerTeams, assignNamed, teamSnapshot } from './teams.js';
import { registerInvitations } from './invitations.js';
import { registerIdentity } from './identity.js';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import {
  COPY,
  MODEL_CATALOG,
  AccountInputSchema,
  AccountSummarySchema,
  SchoolPolicySchema,
  DefaultSchoolPolicy,
  ApiErrorSchema,
  IdResultSchema,
  IdentifierSchema as id,
  ReasonSchema,
  CreateSpaceSchema,
  PublishAssignmentSchema,
  GroupMemberSchema,
  ExitResultSchema,
  type SessionUser,
} from '@campus-ai/shared';
import type { PolicyFactory } from './ability.js';
import { denied, requireSession } from './session.js';
import { hashPassword } from './password.js';
import { csvCell } from '../ledger/audit.js';
import {
  lockSpace,
  readableAsset,
  lockActiveMember,
  requireAction,
  spaceReadScope,
} from './access.js';
import { teacherSpace, completeExit } from './enrollment.js';
import { supportsGatewayStep } from '../../adapters/ai-gateway/index.js';
import { assignmentModels } from '../workflow/admission.js';
import {
  lockMember,
  lockFundingSpace,
  lockSemester,
  conflict,
  semesterView,
  type Tx,
} from '../ledger/locks.js';

const accountRoles = ['TEACHER', 'TA', 'STUDENT'] as const;
const accountParams = z.object({ userId: id });
const spaceParams = z.object({ spaceId: id });
const termParams = z.object({ semesterId: id });
const scoped = '/api/v1/spaces/:spaceId';
const accounts = '/api/v1/accounts';
const errors = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  409: ApiErrorSchema,
};
const secure = { security: [{ cookieSession: [] }], tags: ['education'] };
const mutation = { ...secure, response: { 200: IdResultSchema, ...errors } };
const selected = { id: true, account: true, displayName: true, role: true, status: true } as const;

async function record(
  tx: Tx,
  a: SessionUser,
  action: string,
  resourceId: string,
  traceId: string,
  reason?: string,
) {
  await tx.auditLog.create({
    data: { tenantId: a.tenantId, actorId: a.userId, action, resourceId, traceId, reason },
  });
}

export function registerSchoolControls(
  instance: FastifyInstance,
  db: PrismaClient,
  policyFor: PolicyFactory,
) {
  registerIdentity(instance, db);
  registerInvitations(instance, db);
  registerTeams(instance, db);
  const app = instance.withTypeProvider<ZodTypeProvider>();
  async function actor(req: FastifyRequest, role?: SessionUser['role']) {
    const user = await requireSession(db, req.headers.cookie);
    if (role && user.role !== role) denied();
    return user;
  }
  app.get(
    accounts,
    { schema: { ...secure, response: { 200: AccountSummarySchema.array(), ...errors } } },
    async (req) => {
      const { tenantId } = await actor(req, 'SCHOOL_ADMIN');
      const rows = await db.user.findMany({
        where: { tenantId, role: { in: [...accountRoles] } },
        select: {
          ...selected,
          passwordHash: true,
          accountProfile: { select: { id: true } },
          identityClaims: { where: { status: 'VERIFIED' }, select: { id: true }, take: 1 },
        },
        orderBy: { account: 'asc' },
      });
      return rows
        .filter((u) => !u.account.startsWith('~pending:') || u.accountProfile)
        .map(({ passwordHash, accountProfile, identityClaims, ...user }) =>
          AccountSummarySchema.parse({
            ...user,
            ...(user.role === 'STUDENT' && identityClaims.length === 1 ? { verified: true } : {}),
            provisioned: !!accountProfile || passwordHash !== 'UNPROVISIONED',
          }),
        );
    },
  );
  app.post(accounts, { schema: { ...mutation, body: AccountInputSchema } }, async (req) => {
    const a = await actor(req, 'SCHOOL_ADMIN');
    const { tenantId } = a;
    const { password, ...input } = req.body;
    if (input.role === 'STUDENT' || input.account.startsWith('~pending:')) denied();
    const passwordHash = await hashPassword(password);
    return db.$transaction(async (tx) => {
      const inserted = await tx.user.createMany({
        data: [{ ...input, tenantId, passwordHash }],
        skipDuplicates: true,
      });
      if (!inserted.count) conflict('ACCOUNT_EXISTS');
      const target = await tx.user.findUniqueOrThrow({
        where: { tenantId_account: { tenantId, account: input.account } },
        select: { id: true },
      });
      await record(tx, a, 'ACCOUNT_CREATED', target.id, req.id);
      return target;
    });
  });
  app.post(
    accounts + '/:userId/status',
    {
      schema: {
        ...mutation,
        params: accountParams,
        body: ReasonSchema.extend({ disabled: z.boolean() }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN');
      const { tenantId } = a,
        { userId } = req.params;
      const { disabled, reason } = req.body;
      return db.$transaction(async (tx) => {
        const status = disabled ? 'DISABLED' : 'ACTIVE';
        const [row] = await tx.$queryRaw<
          { status: string }[]
        >`SELECT status FROM "User" WHERE "tenantId"=${tenantId} AND id=${userId} AND role IN ('TEACHER','TA','STUDENT') FOR UPDATE`;
        if (!row) denied();
        if (disabled)
          await tx.session.updateMany({
            where: { tenantId, userId, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        if (row.status !== status) {
          await tx.account.updateMany({
            where: { tenantId, userId },
            data: { securityVersion: { increment: 1 } },
          });
          await tx.user.update({
            where: { tenantId_id: { tenantId, id: userId } },
            data: { status },
          });
          await record(
            tx,
            a,
            disabled ? 'ACCOUNT_DISABLED' : 'ACCOUNT_ENABLED',
            userId,
            req.id,
            reason,
          );
        }
        return { id: userId };
      });
    },
  );
  app.post(
    '/api/v1/semesters',
    {
      schema: {
        ...mutation,
        body: z
          .object({
            termCode: z.string().trim().min(1).max(64),
            regularPoints: z.number().int().nonnegative().max(2147483647),
            reservePoints: z.number().int().nonnegative().max(2147483647),
          })
          .strict()
          .refine((v) => v.regularPoints + v.reservePoints > 0),
      },
    },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN');
      const { tenantId } = a;
      const { termCode, regularPoints, reservePoints } = req.body;
      return db.$transaction(async (tx) => {
        const result = await tx.semesterBudget.createMany({
          data: [
            {
              tenantId,
              termCode,
              totalPoolPoints: regularPoints + reservePoints,
              regularAvailPoints: regularPoints,
              reserveAvailPoints: reservePoints,
            },
          ],
          skipDuplicates: true,
        });
        if (!result.count) conflict('TERM_EXISTS');
        const term = await tx.semesterBudget.findUniqueOrThrow({
          where: { tenantId_termCode: { tenantId, termCode } },
          select: { id: true },
        });
        await record(
          tx,
          a,
          'SEMESTER_BUDGET_OPENED',
          term.id,
          req.id,
          JSON.stringify({ regularPoints, reservePoints }),
        );
        return term;
      });
    },
  );
  app.get(
    '/api/v1/semesters/:semesterId/policy',
    {
      schema: {
        ...secure,
        params: termParams,
        response: {
          200: z.object({
            policy: SchoolPolicySchema,
            level: z.enum(['NORMAL', 'WARNING', 'CRITICAL', 'STOPPED']),
          }),
          ...errors,
        },
      },
    },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN');
      return db.$transaction(
        async (tx) => {
          const budget = await semesterView(tx, a.tenantId, req.params.semesterId);
          const row = await tx.semesterBudget.findUniqueOrThrow({
            where: { id: budget.id },
            select: { policy: true },
          });
          const policy = SchoolPolicySchema.parse(row.policy ?? DefaultSchoolPolicy);
          const reached = (n: number) =>
            budget.exposurePoints * 100n >= budget.totalPoolPoints * BigInt(n);
          const level =
            budget.isPausedByAdmin || reached(policy.stopPercent)
              ? 'STOPPED'
              : reached(policy.criticalPercent)
                ? 'CRITICAL'
                : reached(policy.warningPercent)
                  ? 'WARNING'
                  : 'NORMAL';
          return { policy, level } as const;
        },
        { isolationLevel: 'RepeatableRead' },
      );
    },
  );
  app.post(
    '/api/v1/semesters/:semesterId/policy',
    {
      schema: {
        ...mutation,
        params: termParams,
        body: z.object({ previousVersion: id, policy: SchoolPolicySchema }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN');
      const { semesterId } = req.params,
        { policy, previousVersion } = req.body;
      return db.$transaction(async (tx) => {
        await lockSemester(tx, a.tenantId, semesterId);
        const term = await tx.semesterBudget.findUniqueOrThrow({
          where: { id: semesterId },
          select: { policy: true },
        });
        if (
          SchoolPolicySchema.parse(term.policy ?? DefaultSchoolPolicy).version !==
            previousVersion ||
          policy.version === previousVersion
        )
          conflict('POLICY_CHANGED');
        await tx.semesterBudget.update({
          where: { id: semesterId },
          data: { policy, version: { increment: 1 } },
        });
        await record(
          tx,
          a,
          'POLICY_CHANGED',
          semesterId,
          req.id,
          JSON.stringify({ previousVersion, policy }),
        );
        return { id: semesterId };
      });
    },
  );
  app.get(
    scoped + '/policy',
    {
      schema: { ...secure, params: spaceParams, response: { 200: SchoolPolicySchema, ...errors } },
    },
    async (req) => {
      const a = await actor(req);
      requireAction(policyFor(a.role), 'read', 'Space');
      const [row] = await db.$queryRaw<
        { policy: unknown }[]
      >`SELECT b.policy FROM "Space" s JOIN "SemesterBudget" b ON b.id=s."semesterId" AND b."tenantId"=s."tenantId" WHERE s.id=${req.params.spaceId} AND s."tenantId"=${a.tenantId} AND ${spaceReadScope(a)}`;
      if (!row) denied();
      const base = SchoolPolicySchema.parse(row.policy ?? DefaultSchoolPolicy);
      for (const model of MODEL_CATALOG) {
        if (
          model.id === 'none' ||
          supportsGatewayStep(process.env, { modelId: model.id, quantity: 1 })
        )
          continue;
        const conf = base.models.find((m) => m.modelId === model.id);
        if (conf) conf.enabled = false;
        else base.models.push({ modelId: model.id, enabled: false });
      }
      return base;
    },
  );
  app.post(
    scoped + '/rename',
    { schema: { ...mutation, params: spaceParams, body: CreateSpaceSchema.pick({ name: true }) } },
    async (req) => {
      const a = await actor(req, 'TEACHER');
      return db.$transaction(async (tx) => {
        const space = await teacherSpace(tx, a, req.params.spaceId);
        await tx.space.update({ where: { id: space.id }, data: req.body });
        await record(tx, a, 'SPACE_RENAMED', space.id, req.id);
        return { id: space.id };
      });
    },
  );
  const edit = PublishAssignmentSchema.pick({
    title: true,
    requirements: true,
    dueAt: true,
    stage: true,
    limits: true,
    allowedModelIds: true,
  })
    .partial()
    .extend({
      isOpen: z.boolean().optional(),
      stage: z.string().trim().min(1).max(60).nullable().optional(),
      limits: PublishAssignmentSchema.shape.limits.nullable(),
    })
    .strict()
    .refine((v) => Object.keys(v).length > 0);
  app.post(
    scoped + '/assignments/:assignmentId/update',
    { schema: { ...mutation, params: spaceParams.extend({ assignmentId: id }), body: edit } },
    async (req) => {
      const a = await actor(req, 'TEACHER');
      const { spaceId, assignmentId } = req.params;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        const where = { id: assignmentId, spaceId, tenantId: a.tenantId };
        const current = await tx.assignment.findFirst({ where });
        if (!current) denied();
        const { limits, allowedModelIds, ...rest } = req.body;
        const data = {
          ...rest,
          limits: limits === null ? Prisma.DbNull : limits,
          allowedModelIds: allowedModelIds
            ? assignmentModels(allowedModelIds, current.isClassroomMode)
            : undefined,
        };
        await tx.assignment.update({ where: { id: assignmentId }, data });
        await record(tx, a, 'ASSIGNMENT_UPDATED', assignmentId, req.id);
        return { id: assignmentId };
      });
    },
  );
  app.get(
    scoped + '/groups',
    {
      schema: {
        ...secure,
        params: spaceParams,
        response: { 200: GroupMemberSchema.array(), ...errors },
      },
    },
    async (req) => {
      const a = await actor(req);
      if (a.role !== 'TEACHER' && a.role !== 'STUDENT') denied();
      const { tenantId } = a,
        { spaceId } = req.params;
      return db.$transaction(async (tx) => {
        if (a.role === 'TEACHER') await teacherSpace(tx, a, spaceId);
        else await lockActiveMember(tx, a, spaceId, a.userId, 'STUDENT');
        return tx.spaceMember.findMany({
          where: {
            tenantId,
            spaceId,
            status: 'ACTIVE',
            user: { role: 'STUDENT' },
            ...(a.role === 'STUDENT' ? { userId: a.userId } : {}),
          },
          select: { userId: true, groupName: true },
          orderBy: { userId: 'asc' },
        });
      });
    },
  );
  app.post(
    scoped + '/groups',
    { schema: { ...mutation, params: spaceParams, body: GroupMemberSchema.strict() } },
    async (req) => {
      const a = await actor(req, 'TEACHER');
      const { spaceId } = req.params,
        { userId, groupName } = req.body;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        await lockActiveMember(tx, a, spaceId, userId, 'STUDENT');
        const m = await assignNamed(tx, { tenantId: a.tenantId, spaceId }, userId, groupName);
        await record(tx, a, 'TEAM_MEMBERSHIP_CHANGED', m.id, req.id);
        return m;
      });
    },
  );
  app.post(
    scoped + '/members/:userId/remove',
    {
      schema: {
        ...secure,
        response: { 200: ExitResultSchema, ...errors },
        params: spaceParams.merge(accountParams),
        body: ReasonSchema,
      },
    },
    async (req) => {
      const a = await actor(req);
      if (a.role !== 'TEACHER' && a.role !== 'SCHOOL_ADMIN') denied();
      const { spaceId, userId } = req.params,
        { tenantId } = a;
      return db.$transaction(async (tx) => {
        const space = await lockFundingSpace(tx, tenantId, spaceId);
        if (a.role === 'TEACHER' && a.userId !== space.ownerId) denied();
        const assistant = await tx.spaceMember.findFirst({
          where: { tenantId, spaceId, userId, user: { role: 'TA' } },
        });
        if (assistant) {
          if (assistant.status === 'ACTIVE') {
            await tx.spaceMember.update({
              where: { id: assistant.id },
              data: { status: 'EXITED' },
            });
            await record(tx, a, 'ASSISTANT_REMOVED', assistant.id, req.id, req.body.reason);
          } else if (assistant.status !== 'EXITED') denied();
          return { status: 'EXITED' as const };
        }
        const member = await lockMember(tx, { tenantId, spaceId, userId });
        if (member.status === 'ACTIVE') {
          await tx.spaceMember.update({
            where: { id: member.id },
            data: { status: 'PENDING_EXIT' },
          });
          await record(tx, a, 'MEMBER_REMOVED', member.id, req.id, req.body.reason);
        }
        const status = await completeExit(tx, space, tenantId, userId, a.userId, req.id);
        if (status !== 'EXITED' && status !== 'PENDING_EXIT') denied();
        return { status };
      });
    },
  );

  const assistantView = z.object({ id, displayName: z.string(), account: z.string() });
  app.get(
    scoped + '/assistants',
    {
      schema: {
        ...secure,
        params: spaceParams,
        response: { 200: assistantView.array(), ...errors },
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { spaceId } = req.params;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        return tx.user.findMany({
          where: {
            tenantId: a.tenantId,
            role: 'TA',
            memberships: { some: { spaceId, status: 'ACTIVE' } },
          },
          select: { id: true, account: true, displayName: true },
          orderBy: { account: 'asc' },
        });
      });
    },
  );
  app.post(
    scoped + '/assistants',
    {
      schema: {
        ...mutation,
        params: spaceParams,
        body: z.object({ account: AccountInputSchema.shape.account }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { spaceId } = req.params,
        { tenantId } = a;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        const user = await tx.user.findFirst({
          where: { tenantId, account: req.body.account, role: 'TA', status: 'ACTIVE' },
          select: { id: true },
        });
        if (!user) denied();
        const key = { spaceId, tenantId, userId: user.id };
        const old = await tx.spaceMember.findUnique({ where: { tenantId_spaceId_userId: key } });
        if (old?.status === 'ACTIVE') return user;
        if (old && old.status !== 'EXITED') denied();
        await tx.spaceMember.upsert({
          where: { tenantId_spaceId_userId: key },
          create: key,
          update: { status: 'ACTIVE' },
        });
        await record(tx, a, 'ASSISTANT_ADDED', spaceId, req.id, user.id);
        return user;
      });
    },
  );
  app.post(
    scoped + '/supplements/:requestId/reject',
    { schema: { ...mutation, params: spaceParams.extend({ requestId: id }), body: ReasonSchema } },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN'),
        { spaceId, requestId } = req.params,
        { tenantId } = a;
      return db.$transaction(async (tx) => {
        await lockFundingSpace(tx, tenantId, spaceId);
        const where = { id: requestId, spaceId, tenantId };
        const old = await tx.budgetSupplementRequest.findFirst({ where });
        if (!old) denied();
        if (old.status === 'REJECTED') return { id: requestId };
        if (old.status !== 'PENDING') conflict('REQUEST_CLOSED');
        await tx.budgetSupplementRequest.update({
          where,
          data: { status: 'REJECTED', decidedAt: new Date(), rejectionReason: req.body.reason },
        });
        await record(tx, a, 'SUPPLEMENT_REJECTED', requestId, req.id, req.body.reason);
        return { id: requestId };
      });
    },
  );
  app.post(
    scoped + '/runs/:runId/submit-work',
    {
      schema: {
        ...mutation,
        params: spaceParams.extend({ runId: id }),
        body: z.object({}).strict().optional(),
      },
    },
    async (req) => {
      const a = await actor(req, 'STUDENT'),
        { spaceId, runId } = req.params,
        { tenantId, userId: studentId } = a;
      return db.$transaction(async (tx) => {
        await lockSpace(tx, tenantId, spaceId);
        await lockActiveMember(tx, a, spaceId, studentId, 'STUDENT');
        const run = await tx.workflowRun.findFirst({
          where: { tenantId, spaceId, studentId, id: runId },
          select: {
            assignmentId: true,
            status: true,
            accountingFinalized: true,
            assignment: { select: { manualSubmission: true, isOpen: true, groupWork: true } },
            submissions: { select: { id: true } },
            nodes: {
              where: {
                isActiveAttempt: true,
                accountingFinalized: true,
                status: 'SUCCEEDED',
                assets: { some: {} },
              },
              select: { id: true },
              take: 1,
            },
          },
        });
        if (!run) denied();
        if (run.submissions[0]) return run.submissions[0];
        if (!run.assignment.manualSubmission || !run.assignment.isOpen)
          conflict('ASSIGNMENT_CLOSED');
        if (
          !run.accountingFinalized ||
          !['SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(run.status) ||
          !run.nodes.length
        )
          conflict('WORK_NOT_READY');
        const result = await tx.submission.create({
          data: {
            tenantId,
            spaceId,
            studentId,
            assignmentId: run.assignmentId,
            workflowRunId: runId,
            teamSnapshot: run.assignment.groupWork
              ? await teamSnapshot(tx, { tenantId, spaceId }, studentId, true)
              : undefined,
          },
          select: { id: true },
        });
        await record(tx, a, 'WORK_SUBMITTED', result.id, req.id, runId);
        return result;
      });
    },
  );
  app.get(
    scoped + '/progress.csv',
    { schema: { ...secure, params: spaceParams, response: { 200: z.string(), ...errors } } },
    async (req, reply) => {
      const a = await actor(req, 'TEACHER'),
        { spaceId } = req.params,
        { tenantId } = a;
      requireAction(policyFor(a.role), 'read', 'Submission');
      requireAction(policyFor(a.role), 'read', 'Roster');
      const csv = await db.$transaction(async (tx) => {
        const space = await lockSpace(tx, tenantId, spaceId, true);
        if (space.ownerId !== a.userId) denied();
        const rows = await tx.submission.findMany({
          where: { tenantId, spaceId },
          orderBy: [{ submittedAt: 'desc' }, { id: 'asc' }],
          select: {
            assignment: { select: { title: true } },
            member: { select: { user: { select: { account: true, displayName: true } } } },
            submittedAt: true,
            review: { select: { score: true, recommended: true } },
          },
        });
        await record(tx, a, 'PROGRESS_EXPORTED', spaceId, req.id, String(rows.length));
        const header = COPY.progressColumns;
        return (
          '\uFEFF' +
          [
            [
              header.assignment,
              header.number,
              header.name,
              header.time,
              header.score,
              header.recommended,
            ],
            ...rows.map((row) => [
              row.assignment.title,
              row.member.user.account,
              row.member.user.displayName,
              row.submittedAt.toISOString(),
              row.review?.score ?? null,
              row.review ? Number(row.review.recommended) : null,
            ]),
          ]
            .map((row) => row.map(csvCell).join(','))
            .join('\r\n')
        );
      });
      return reply
        .type('text/csv; charset=utf-8')
        .header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="progress.csv"')
        .send(csv);
    },
  );
  // Only the owner of an already accessible original may consent to a bounded diagnostic read.
  app.post(
    '/api/v1/ops/tickets/:ticketId/asset-consent',
    {
      schema: {
        ...mutation,
        params: z.object({ ticketId: id }),
        body: z.object({ assetId: id, minutes: z.number().int().min(0).max(60) }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'STUDENT');
      const { tenantId, userId } = a,
        { assetId, minutes } = req.body;
      return db.$transaction(async (tx) => {
        await readableAsset(tx, a, policyFor(a.role), assetId);
        const row = await tx.assetObject.findFirst({
          where: { id: assetId, tenantId, nodeRun: { workflowRun: { studentId: userId } } },
          select: { nodeRun: { select: { workflowRunId: true } } },
        });
        if (!row) denied();
        const changed = await tx.opsTicket.updateMany({
          where: {
            id: req.params.ticketId,
            tenantId,
            status: 'OPEN',
            targetTaskId: row.nodeRun.workflowRunId,
          },
          data: {
            approvedAssetId: minutes ? assetId : null,
            consentingUserId: minutes ? userId : null,
            assetReadUntil: minutes ? new Date(Date.now() + minutes * 60_000) : null,
          },
        });
        if (changed.count !== 1) denied();
        await record(
          tx,
          a,
          minutes ? 'ASSET_CONSENT_GRANTED' : 'ASSET_CONSENT_REVOKED',
          assetId,
          req.id,
          JSON.stringify({ ticketId: req.params.ticketId, minutes }),
        );
        return { id: req.params.ticketId };
      });
    },
  );
}
