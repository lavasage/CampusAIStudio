import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import {
  ApiErrorSchema,
  IdResultSchema,
  IdentifierSchema as id,
  ReasonSchema,
  RosterRowSchema,
  type SessionUser,
} from '@campus-ai/shared';
import { requireSession, denied } from './session.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { numberLock, teacherSpace, addMember } from './enrollment.js';
import { appendAudit } from '../observability-audit/audit.js';

export const errors = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  409: ApiErrorSchema,
};
export const secure = { tags: ['admission'], security: [{ cookieSession: [] }] };
export const change = { ...secure, response: { 200: IdResultSchema, ...errors } };
export const spaceParams = z.object({ spaceId: id });
export const bySpace = '/api/v1/spaces/:spaceId';
export function actorFor(db: PrismaClient) {
  return async (req: FastifyRequest, ...roles: SessionUser['role'][]) => {
    const user = await requireSession(
      db,
      req.headers.cookie,
      undefined,
      false,
      [
        '/api/v1/student/identity',
        '/api/v1/student/project-offers',
        '/api/v1/student/invitations/respond',
      ].includes(req.routeOptions.url ?? '')
        ? 'account'
        : 'business',
    );
    if (!roles.includes(user.role)) denied();
    return user;
  };
}
const shape = { studentNumber: true, name: true, status: true, reason: true } as const;
const view = z.object({
  studentNumber: z.string().nullable(),
  name: z.string().nullable(),
  status: z.string(),
  reason: z.string().nullable(),
});
const item = view.extend({ id });
const decision = ReasonSchema.extend({ approve: z.boolean() }).strict();
export async function verified(tx: Tx, a: SessionUser) {
  const claim = await tx.identityClaim.findFirst({
    where: {
      tenantId: a.tenantId,
      userId: a.userId,
      status: 'VERIFIED',
      user: { status: 'ACTIVE', role: 'STUDENT' },
    },
  });
  if (!claim) denied();
  return claim;
}
async function state(tx: Tx, a: SessionUser) {
  const latest = await tx.identityClaim.findFirst({
    where: { tenantId: a.tenantId, userId: a.userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: shape,
  });
  if (latest?.studentNumber.startsWith('~guest:')) return { ...latest, studentNumber: null };
  return latest ?? { studentNumber: null, name: null, reason: null, status: 'UNBOUND' };
}
const active = ['PENDING', 'CONFLICT'];
async function managed(tx: Tx, a: SessionUser) {
  const { tenantId } = a;
  if (a.role === 'SCHOOL_ADMIN') return {};
  if (a.role !== 'TEACHER') denied();
  const rows = await tx.rosterEntry.findMany({
    where: {
      tenantId,
      space: { ownerId: a.userId, status: 'ACTIVE', type: 'COURSE' },
      conflictName: null,
    },
    select: { studentNumber: true, name: true },
  });
  return { OR: rows, status: 'PENDING' };
}
export function registerIdentity(instance: FastifyInstance, db: PrismaClient) {
  const app = instance.withTypeProvider<ZodTypeProvider>(),
    actor = actorFor(db),
    url = '/api/v1/student/identity',
    claims = '/api/v1/identity-claims';
  const read = { ...secure, response: { 200: view, ...errors } };
  app.get(url, { schema: read }, async (req) => state(db, await actor(req, 'STUDENT')));
  app.post(url, { schema: { ...read, body: RosterRowSchema } }, async (req) => {
    const a = await actor(req, 'STUDENT'),
      { tenantId, userId } = a,
      { studentNumber, name } = req.body;
    return db.$transaction(async (tx) => {
      await numberLock(tx, tenantId, studentNumber);
      await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId"=${tenantId} AND id=${userId} FOR UPDATE`;
      const latest = await state(tx, a);
      if (latest.status === 'VERIFIED') conflict('IDENTITY_VERIFIED');
      if (
        active.includes(latest.status) &&
        latest.studentNumber === studentNumber &&
        latest.name === name
      )
        return latest;
      const current = await tx.user.findFirst({
        where: {
          id: userId,
          tenantId,
          status: 'ACTIVE',
          role: 'STUDENT',
          accountProfile: { isNot: null },
        },
      });
      if (!current) denied();
      await tx.identityClaim.updateMany({
        where: { tenantId, userId, status: { in: active } },
        data: { status: 'SUPERSEDED' },
      });
      const existing = await tx.user.findUnique({
        where: { tenantId_account: { tenantId, account: studentNumber } },
        include: { accountProfile: { select: { id: true } } },
      });
      const pending = await tx.identityClaim.count({
        where: { tenantId, studentNumber, status: 'PENDING' },
      });
      const blocked =
        pending ||
        (existing &&
          (existing.role !== 'STUDENT' ||
            existing.status !== 'ACTIVE' ||
            existing.displayName !== name ||
            existing.passwordHash !== 'UNPROVISIONED' ||
            existing.accountProfile));
      const claim = await tx.identityClaim.create({
        data: { tenantId, userId, studentNumber, name, status: blocked ? 'CONFLICT' : 'PENDING' },
      });
      await appendAudit(tx, 'IDENTITY_CLAIMED', req.id, tenantId, userId, claim.id);
      return view.parse(claim);
    });
  });
  app.get(
    claims,
    { schema: { ...secure, response: { 200: item.array(), ...errors } } },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN', 'TEACHER');
      return db.identityClaim.findMany({
        where: { tenantId: a.tenantId, status: { in: active }, ...(await managed(db, a)) },
        select: { ...shape, id: true },
        orderBy: { createdAt: 'asc' },
      });
    },
  );
  app.post(
    claims + '/:id/decide',
    { schema: { ...change, params: z.object({ id }), body: decision } },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN', 'TEACHER'),
        { tenantId } = a,
        { approve, reason } = req.body;
      return db.$transaction(async (tx) => {
        const where = { id: req.params.id, tenantId };
        const old = await tx.identityClaim.findFirst({ where });
        if (!old) denied();
        await numberLock(tx, tenantId, old.studentNumber);
        if (a.role === 'TEACHER') {
          const match = await tx.$queryRaw<
            { id: string }[]
          >`SELECT s.id FROM "Space" s JOIN "RosterEntry" r ON (r."tenantId",r."spaceId")=(s."tenantId",s.id)
       WHERE s."tenantId"=${tenantId} AND s.type='COURSE' AND s.status='ACTIVE' AND s."ownerId"=${a.userId}
       AND r."studentNumber"=${old.studentNumber} AND r.name=${old.name} AND r."conflictName" IS NULL FOR SHARE OF s SKIP LOCKED`;
          if (!match.length || old.status !== 'PENDING') denied();
        }
        const { studentNumber, name, userId } = old;
        await tx.$queryRaw`SELECT id FROM "User" WHERE "tenantId"=${tenantId} AND (id=${userId} OR account=${studentNumber}) ORDER BY id FOR UPDATE`;
        const current = await tx.user.findFirst({
          where: { id: userId, tenantId, status: 'ACTIVE', role: 'STUDENT' },
          include: { accountProfile: true },
        });
        const claim = await tx.identityClaim.findFirst({ where: { ...where, userId } });
        if (!claim || !current?.accountProfile || !active.includes(claim.status))
          conflict('CLAIM_CLOSED');
        let targetId = userId;
        if (approve) {
          const existing = await tx.user.findUnique({
            where: { tenantId_account: { tenantId, account: studentNumber } },
            include: { accountProfile: true },
          });
          if (
            !current.account.startsWith('~pending:') ||
            (await tx.spaceMember.count({ where: { tenantId, userId } }))
          )
            conflict('IDENTITY_CONFLICT');
          if (existing) {
            if (
              existing.role !== 'STUDENT' ||
              existing.status !== 'ACTIVE' ||
              existing.accountProfile ||
              existing.passwordHash !== 'UNPROVISIONED' ||
              existing.displayName !== name
            )
              conflict('IDENTITY_CONFLICT');
            targetId = existing.id;
            await tx.account.update({
              where: { id: current.accountProfile.id },
              data: { userId: targetId, securityVersion: { increment: 1 } },
            });
            await tx.session.updateMany({
              where: { tenantId, userId, revokedAt: null },
              data: { userId: targetId },
            });
            await tx.user.update({ where: { id: userId }, data: { status: 'DISABLED' } });
          } else {
            await tx.user.update({
              where: { id: userId },
              data: { account: studentNumber, displayName: name },
            });
          }
          await tx.identityClaim.updateMany({
            where: { tenantId, studentNumber, status: 'PENDING', id: { not: claim.id } },
            data: { status: 'CONFLICT' },
          });
        }
        await tx.identityClaim.update({
          where,
          data: {
            status: approve ? 'VERIFIED' : 'REJECTED',
            reviewedBy: a.userId,
            reviewedAt: new Date(),
            userId: targetId,
            reason: approve ? null : reason,
          },
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            actorId: a.userId,
            traceId: req.id,
            resourceId: claim.id,
            action: approve ? 'IDENTITY_VERIFIED' : 'IDENTITY_REJECTED',
            reason,
          },
        });
        return { id: claim.id };
      });
    },
  );
  app.post(
    '/api/v1/accounts/:userId/student-name',
    {
      schema: {
        ...change,
        params: z.object({ userId: id }),
        body: ReasonSchema.extend({
          previous: RosterRowSchema.shape.name,
          name: RosterRowSchema.shape.name,
        }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'SCHOOL_ADMIN'),
        { tenantId } = a,
        { userId } = req.params,
        { previous, name, reason } = req.body;
      return db.$transaction(async (tx) => {
        const u = await tx.user.findFirst({
          where: { id: userId, tenantId, role: 'STUDENT', status: 'ACTIVE' },
          select: { account: true },
        });
        if (!u || u.account.startsWith('~pending:')) denied();
        const studentNumber = u.account;
        await numberLock(tx, tenantId, studentNumber);
        const key = { tenantId, userId, studentNumber };
        const changed = await tx.user.updateMany({
          where: {
            id: userId,
            tenantId,
            account: studentNumber,
            displayName: previous,
            status: 'ACTIVE',
          },
          data: { displayName: name },
        });
        if (!changed.count || previous === name) conflict('IDENTITY_CONFLICT');
        const claim = await tx.identityClaim.findFirst({
          where: { ...key, status: 'VERIFIED', name: previous },
        });
        if (!claim) denied();
        await tx.identityClaim.update({ where: { id: claim.id }, data: { status: 'SUPERSEDED' } });
        const corrected = await tx.identityClaim.create({
          data: { ...key, name, status: 'VERIFIED', reviewedAt: new Date(), reviewedBy: a.userId },
        });
        await tx.rosterEntry.updateMany({
          where: { ...key, name: previous, conflictName: null, space: { status: 'ACTIVE' } },
          data: { name },
        });
        await tx.rosterEntry.updateMany({
          where: { ...key, conflictName: name, space: { status: 'ACTIVE' } },
          data: { name, conflictName: null },
        });
        await tx.auditLog.create({
          data: {
            tenantId,
            actorId: a.userId,
            action: 'STUDENT_NAME_CORRECTED',
            resourceId: corrected.id,
            reason: JSON.stringify({ previousClaim: claim.id, reason }),
            traceId: req.id,
          },
        });
        return { id: corrected.id };
      });
    },
  );
  app.post(
    bySpace + '/restore-member',
    {
      schema: {
        ...change,
        params: spaceParams,
        body: ReasonSchema.extend({ studentNumber: RosterRowSchema.shape.studentNumber }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { spaceId } = req.params,
        { tenantId } = a;
      return db.$transaction(async (tx) => {
        if ((await teacherSpace(tx, a, spaceId)).type !== 'COURSE') denied();
        const entry = await tx.rosterEntry.findFirst({
          where: { tenantId, spaceId, studentNumber: req.body.studentNumber, conflictName: null },
        });
        if (!entry?.userId) denied();
        const result = await addMember(tx, a, spaceId, entry.userId, req.id, true);
        await tx.auditLog.create({
          data: {
            tenantId,
            actorId: a.userId,
            traceId: req.id,
            resourceId: result.id,
            action: 'MEMBER_RESTORED',
            reason: req.body.reason,
          },
        });
        return { id: result.id };
      });
    },
  );
}
