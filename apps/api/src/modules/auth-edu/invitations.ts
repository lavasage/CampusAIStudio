import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { PrismaClient, Invitation } from '@prisma/client';
import { z } from 'zod';
import { IdentifierSchema as id, type SessionUser } from '@campus-ai/shared';
import { lookup, requireContact } from './auth-security.js';
import { phoneHash, authorizeGuest, guestName, checkRecipient } from './project-guest.js';
import { denied } from './session.js';
import { actorFor, secure, errors, change, spaceParams, bySpace, verified } from './identity.js';
import { addMember, teacherSpace } from './enrollment.js';
import { lockSpace } from './access.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { appendAudit } from '../observability-audit/audit.js';
const modes = z.enum(['ROSTER', 'REVIEW', 'OPEN', 'CLOSED', 'TARGET']);
const invitation = z
  .object({
    mode: modes,
    expiresAt: z.string().datetime(),
    memberLimit: z.number().int().positive().max(100000).optional(),
    targetId: id.optional(),
    phone: z.string().trim().min(1).max(32).optional(),
    description: z.string().trim().max(600).optional(),
    identity: z.string().trim().max(80).optional(),
  })
  .strict();
const code = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{32}$/);
const basic = z.object({
  id,
  code,
  mode: modes,
  status: z.string(),
  description: z.string(),
  identity: z.string(),
  expiresAt: z.string(),
});
const summary = basic.extend({
  name: z.string(),
  type: z.enum(['COURSE', 'PROJECT']),
  ownerName: z.string(),
  quotaRule: z.enum(['PERSONAL', 'SHARED_LIMIT']),
});
const person = z.object({ studentNumber: z.string(), name: z.string() });
const management = z.object({
  roster: person.extend({ status: z.string() }).array(),
  invitations: basic
    .extend({ memberLimit: z.number().nullable(), targetName: z.string().nullable() })
    .array(),
  requests: person.extend({ id, status: z.string() }).array(),
  candidates: person.extend({ id }).array(),
});
const result = z.object({ status: z.string() });
const userInfo = { id: true, account: true, displayName: true, status: true } as const;
const publicName = (u: { account: string; displayName: string }) => ({
  studentNumber: u.account,
  name: u.displayName,
});
function status(item: Invitation, ownerId: string | null, active: boolean) {
  if (item.status !== 'OPEN') return item.status;
  if (!active || ownerId !== item.ownerId) return 'REVOKED';
  if (item.mode === 'CLOSED') return 'CLOSED';
  return item.expiresAt.getTime() <= Date.now() ? 'EXPIRED' : 'OPEN';
}
const row = (i: Invitation, state: string) => ({
  id: i.id,
  mode: modes.parse(i.mode),
  status: state,
  code: i.code,
  description: i.description,
  identity: i.identity,
  expiresAt: i.expiresAt.toISOString(),
});
async function candidates(tx: Tx, a: SessionUser) {
  return tx.user.findMany({
    where: {
      tenantId: a.tenantId,
      role: 'STUDENT',
      status: 'ACTIVE',
      identityClaims: { some: { status: 'VERIFIED' } },
      memberships: { some: { status: 'ACTIVE', space: { status: 'ACTIVE', ownerId: a.userId } } },
    },
    select: userInfo,
    orderBy: { account: 'asc' },
  });
}
async function overview(tx: Tx, a: SessionUser, spaceId: string) {
  const { tenantId } = a,
    key = { tenantId, spaceId },
    space = await teacherSpace(tx, a, spaceId);
  const entries = await tx.rosterEntry.findMany({
    where: key,
    include: { user: { select: { ...userInfo, accountProfile: { select: { id: true } } } } },
    orderBy: { studentNumber: 'asc' },
  });
  const claims = await tx.identityClaim.findMany({
    where: {
      tenantId,
      studentNumber: { in: entries.map((e) => e.studentNumber) },
      status: { in: ['VERIFIED', 'PENDING', 'CONFLICT'] },
    },
    select: { studentNumber: true, status: true, name: true },
  });
  const members = await tx.spaceMember.findMany({
    where: key,
    select: { userId: true, status: true },
  });
  const roster = entries.map((e) => {
    const user = e.user,
      m = members.find((m) => m.userId === user?.id),
      matching = claims.filter((c) => c.studentNumber === e.studentNumber);
    let state = 'UNREGISTERED';
    if (user?.status === 'DISABLED') state = 'DISABLED';
    else if (m && m.status !== 'ACTIVE') state = 'EXITED';
    else if (e.conflictName) state = 'CONFLICT';
    else if (matching.some((c) => c.status === 'VERIFIED' && c.name === e.name) && m)
      state = 'JOINED';
    else if (matching.some((c) => c.status === 'CONFLICT' || c.name !== e.name)) state = 'CONFLICT';
    else if (matching.length) state = 'PENDING';
    else if (user?.accountProfile) state = 'UNBOUND';
    return { studentNumber: e.studentNumber, name: e.conflictName ?? e.name, status: state };
  });
  const invites = await tx.invitation.findMany({
    where: { ...key, ownerId: a.userId },
    include: {
      target: { select: userInfo },
      requests: { include: { user: { select: userInfo } } },
    },
    orderBy: { createdAt: 'desc' },
  });
  return {
    roster,
    invitations: invites.map((i) => ({
      ...row(i, status(i, a.userId, true)),
      memberLimit: i.memberLimit,
      targetName: i.target?.displayName ?? i.maskedRecipient ?? null,
    })),
    requests: invites.flatMap((i) =>
      i.requests
        .filter(
          (r) =>
            i.mode === 'REVIEW' && r.status === 'PENDING' && status(i, a.userId, true) === 'OPEN',
        )
        .map((r) => ({ ...publicName(r.user), id: r.id, status: r.status })),
    ),
    candidates:
      space.type === 'PROJECT'
        ? (await candidates(tx, a))
            .filter((u) => !members.some((m) => m.userId === u.id))
            .map((u) => ({ id: u.id, ...publicName(u) }))
        : [],
  };
}
const details = {
  space: {
    select: {
      type: true,
      name: true,
      status: true,
      ownerId: true,
      owner: { select: { displayName: true } },
    },
  },
} as const;
async function preview(tx: Tx, a: SessionUser, inviteCode: string) {
  const { tenantId, userId } = a;
  const i = await tx.invitation.findFirst({
    where: { tenantId, code: inviteCode },
    include: { ...details, requests: { where: { userId }, select: { status: true } } },
  });
  if (!i) denied();
  await checkRecipient(tx, a, i);
  const active = status(i, i.space.ownerId, i.space.status === 'ACTIVE');
  const response = i.requests[0]?.status;
  const current =
    response && (['ACCEPTED', 'REJECTED'].includes(response) || active === 'OPEN')
      ? response
      : active;
  return {
    ...row(i, current),
    name: i.space.name,
    type: i.space.type,
    ownerName: i.space.owner?.displayName ?? '',
    quotaRule: i.space.type === 'PROJECT' ? ('SHARED_LIMIT' as const) : ('PERSONAL' as const),
  };
}
async function locked(tx: Tx, tenantId: string, inviteCode: string) {
  const initial = await tx.invitation.findFirst({
    where: { tenantId, code: inviteCode },
    select: { spaceId: true },
  });
  if (!initial) denied();
  const space = await lockSpace(tx, tenantId, initial.spaceId);
  const value = await tx.invitation.findUniqueOrThrow({ where: { code: inviteCode, tenantId } });
  if (status(value, space.ownerId, true) !== 'OPEN') conflict('INVITATION_CLOSED');
  return value;
}
async function approve(tx: Tx, a: SessionUser, item: Invitation, userId: string, traceId: string) {
  const { tenantId, spaceId } = item;
  const prior = await tx.spaceMember.findUnique({
    where: { tenantId_spaceId_userId: { tenantId, spaceId, userId } },
  });
  if (prior && prior.status !== 'ACTIVE') conflict('MEMBER_CONFIRMATION_REQUIRED');
  if (
    !prior &&
    item.memberLimit !== null &&
    (await tx.joinRequest.count({
      where: { tenantId, invitationId: item.id, status: 'ACCEPTED' },
    })) >= item.memberLimit
  )
    conflict('INVITATION_FULL');
  return addMember(tx, a, spaceId, userId, traceId);
}
export function registerInvitations(instance: FastifyInstance, db: PrismaClient) {
  const app = instance.withTypeProvider<ZodTypeProvider>(),
    actor = actorFor(db),
    base = bySpace + '/invitations',
    mine = '/api/v1/student/invitations';
  app.get(
    bySpace + '/admission',
    { schema: { ...secure, params: spaceParams, response: { 200: management, ...errors } } },
    async (req) => {
      const a = await actor(req, 'TEACHER');
      return db.$transaction((tx) => overview(tx, a, req.params.spaceId));
    },
  );
  app.post(
    base,
    {
      schema: {
        ...secure,
        params: spaceParams,
        body: invitation,
        response: { 200: z.object({ id, code }), ...errors },
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { spaceId } = req.params,
        { tenantId } = a,
        { phone, ...input } = req.body;
      const { mode, targetId } = input;
      const recipient = phone ? requireContact(phone) : undefined;
      if (recipient && (recipient.channel !== 'SMS' || targetId)) denied();
      const recipientHash = recipient ? lookup(recipient.address) : null;
      return db.$transaction(async (tx) => {
        const space = await teacherSpace(tx, a, spaceId);
        const expiresAt = new Date(req.body.expiresAt);
        if (expiresAt.getTime() <= Date.now()) conflict('INVITATION_CLOSED');
        if (space.type === 'PROJECT') {
          if (
            mode !== 'TARGET' ||
            (!recipientHash &&
              (!targetId || !(await candidates(tx, a)).some((u) => u.id === targetId)))
          )
            denied();
          if (
            targetId &&
            (await tx.spaceMember.count({ where: { tenantId, spaceId, userId: targetId } }))
          )
            conflict('MEMBER_CONFIRMATION_REQUIRED');
        } else if (mode === 'TARGET' || targetId || recipient) denied();
        await tx.invitation.updateMany({
          where: { tenantId, spaceId, targetId: targetId ?? null, recipientHash, status: 'OPEN' },
          data: { status: 'REVOKED' },
        });
        const item = await tx.invitation.create({
          data: {
            ...input,
            recipientHash,
            maskedRecipient: recipient?.masked,
            tenantId,
            spaceId,
            expiresAt,
            code: randomBytes(16).toString('hex'),
            ownerId: a.userId,
          },
          select: { id: true, code: true },
        });
        await appendAudit(tx, 'INVITATION_CREATED', req.id, tenantId, a.userId, item.id);
        return item;
      });
    },
  );
  app.post(
    base + '/:id/revoke',
    {
      schema: {
        ...change,
        params: spaceParams.extend({ id }),
        body: z.object({}).strict().optional(),
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { id, spaceId } = req.params;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        const found = await tx.invitation.updateMany({
          where: { tenantId: a.tenantId, id, spaceId, status: 'OPEN' },
          data: { status: 'REVOKED' },
        });
        if (!found.count) conflict('INVITATION_CLOSED');
        await appendAudit(tx, 'INVITATION_REVOKED', req.id, a.tenantId, a.userId, id);
        return { id };
      });
    },
  );
  app.get(
    '/api/v1/student/project-offers',
    { schema: { ...secure, response: { 200: summary.array(), ...errors } } },
    async (req) => {
      const a = await actor(req, 'STUDENT');
      return db.$transaction(
        async (tx) => {
          const hash = await phoneHash(tx, a);
          if (!hash) return [];
          const rows = await tx.invitation.findMany({
            where: {
              tenantId: a.tenantId,
              recipientHash: hash,
              targetId: null,
              mode: 'TARGET',
              status: 'OPEN',
              space: { type: 'PROJECT', status: 'ACTIVE' },
              expiresAt: { gt: new Date() },
            },
            select: { code: true },
            orderBy: { createdAt: 'desc' },
          });
          const offers = await Promise.all(rows.map((r) => preview(tx, a, r.code)));
          return offers.filter((o) => o.status === 'OPEN');
        },
        { isolationLevel: 'RepeatableRead' },
      );
    },
  );
  app.get(
    mine,
    { schema: { ...secure, response: { 200: summary.array(), ...errors } } },
    async (req) => {
      const a = await actor(req, 'STUDENT');
      return db.$transaction(async (tx) => {
        await verified(tx, a);
        const hash = await phoneHash(tx, a);
        const rows = await tx.invitation.findMany({
          where: {
            tenantId: a.tenantId,
            OR: [
              ...(hash ? [{ recipientHash: hash, targetId: null, status: 'OPEN' }] : []),
              { targetId: a.userId },
              { requests: { some: { userId: a.userId } } },
            ],
          },
          select: { code: true },
          orderBy: { createdAt: 'desc' },
        });
        return Promise.all(rows.map((r) => preview(tx, a, r.code)));
      });
    },
  );
  app.post(
    mine + '/preview',
    {
      schema: {
        ...secure,
        body: z.object({ code }).strict(),
        response: { 200: summary, ...errors },
      },
    },
    async (req) => {
      const a = await actor(req, 'STUDENT');
      await verified(db, a);
      return preview(db, a, req.body.code);
    },
  );
  app.post(
    mine + '/respond',
    {
      schema: {
        ...secure,
        body: z.object({ code, accept: z.boolean(), name: guestName.optional() }).strict(),
        response: { 200: result, ...errors },
      },
    },
    async (req) => {
      const a = await actor(req, 'STUDENT'),
        { tenantId, userId } = a;
      return db.$transaction(async (tx) => {
        const item = await locked(tx, tenantId, req.body.code);
        await checkRecipient(tx, a, item);
        if (item.recipientHash && req.body.accept)
          await authorizeGuest(tx, a, item, req.body.name, req.id);
        const who = item.recipientHash && !req.body.accept ? null : await verified(tx, a);
        if (who?.studentNumber.startsWith('~guest:') && item.mode !== 'TARGET') denied();
        const key = { tenantId, userId, invitationId: item.id };
        const old = await tx.joinRequest.findUnique({
          where: { tenantId_invitationId_userId: key },
        });
        if (old && old.status !== 'PENDING') return { status: old.status };
        let next = 'REJECTED';
        if (req.body.accept) {
          if (
            item.mode === 'ROSTER' &&
            !(await tx.rosterEntry.count({
              where: {
                tenantId,
                spaceId: item.spaceId,
                userId,
                studentNumber: who!.studentNumber,
                name: who!.name,
                conflictName: null,
              },
            }))
          )
            denied();
          const existing = await tx.spaceMember.findFirst({
            where: { tenantId, spaceId: item.spaceId, userId },
          });
          if (existing && existing.status !== 'ACTIVE') conflict('MEMBER_CONFIRMATION_REQUIRED');
          next = item.mode === 'REVIEW' && !existing ? 'PENDING' : 'ACCEPTED';
          if (next === 'ACCEPTED') await approve(tx, a, item, userId, req.id);
        }
        await tx.joinRequest.upsert({
          where: { tenantId_invitationId_userId: key },
          create: { ...key, status: next },
          update: { status: next },
        });
        if (item.targetId || item.recipientHash)
          await tx.invitation.update({
            where: { id: item.id },
            data: { status: next, targetId: userId },
          });
        await appendAudit(tx, 'INVITATION_' + next, req.id, tenantId, userId, item.id);
        return { status: next };
      });
    },
  );
  app.post(
    bySpace + '/requests/:id/decide',
    {
      schema: {
        ...change,
        params: spaceParams.extend({ id }),
        body: z.object({ approve: z.boolean() }).strict(),
      },
    },
    async (req) => {
      const a = await actor(req, 'TEACHER'),
        { tenantId } = a,
        { spaceId, id } = req.params;
      return db.$transaction(async (tx) => {
        await teacherSpace(tx, a, spaceId);
        const entry = await tx.joinRequest.findFirst({
          where: { id, tenantId, invitation: { spaceId, mode: 'REVIEW' } },
          include: { invitation: true },
        });
        if (!entry) denied();
        const item = await locked(tx, tenantId, entry.invitation.code);
        if (entry.status !== 'PENDING') conflict('REQUEST_CLOSED');
        if (req.body.approve) await approve(tx, a, item, entry.userId, req.id);
        const next = req.body.approve ? 'ACCEPTED' : 'REJECTED';
        await tx.joinRequest.update({ where: { id }, data: { status: next, decidedBy: a.userId } });
        await appendAudit(tx, 'JOIN_' + next, req.id, tenantId, a.userId, id);
        return { id };
      });
    },
  );
}
