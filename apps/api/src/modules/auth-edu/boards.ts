import { StudioRevisionSchema as revision, TeachingSnapshotsSchema } from '@campus-ai/shared';
const entry = TeachingSnapshotsSchema.element;
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { IdentifierSchema as id, StudioBoardSchema as board } from '@campus-ai/shared';
import { actorFor, secure, errors, spaceParams, bySpace } from './identity.js';
import { lockActiveMember, lockSpace } from './access.js';
import { teacherSpace } from './enrollment.js';
import { denied } from './session.js';
import { conflict } from '../ledger/locks.js';
import { appendAudit } from '../observability-audit/audit.js';

const params = spaceParams.extend({ assignmentId: id });
const editable = { content: true, version: true, updatedAt: true } as const;

export function registerBoards(instance: FastifyInstance, db: PrismaClient) {
  const app = instance.withTypeProvider<ZodTypeProvider>(),
    actor = actorFor(db);
  const path = bySpace + '/assignments/:assignmentId/board';
  // Cookies are shared between tabs. A pending draft belongs to the student
  // who opened the editor even if another tab signs in to a different account.
  function checkOwner(expected: string | string[] | undefined, actual: string) {
    if (expected !== undefined && expected !== encodeURIComponent(actual)) denied();
  }
  app.get(
    path,
    { schema: { ...secure, params, response: { 200: revision.nullable(), ...errors } } },
    async (req) => {
      const a = await actor(req, 'STUDENT'),
        { tenantId, userId: studentId } = a,
        { spaceId, assignmentId } = req.params;
      checkOwner(req.headers['x-expected-user'], studentId);
      return db.$transaction(async (tx) => {
        await lockSpace(tx, tenantId, spaceId);
        await lockActiveMember(tx, a, spaceId, studentId, 'STUDENT');
        if (!(await tx.assignment.count({ where: { id: assignmentId, tenantId, spaceId } })))
          denied();
        const current = await tx.studioRevision.findFirst({
          where: { tenantId, spaceId, assignmentId, studentId, slot: 'draft' },
          select: editable,
        });
        return current
          ? revision.parse({ ...current, updatedAt: current.updatedAt.toISOString() })
          : null;
      });
    },
  );
  app.post(
    path,
    {
      schema: {
        ...secure,
        params,
        body: z
          .object({
            version: z.number().int().nonnegative(),
            content: board,
            share: z.boolean().default(false),
          })
          .strict(),
        response: { 200: revision, ...errors },
      },
    },
    async (req) => {
      const a = await actor(req, 'STUDENT'),
        { tenantId, userId: studentId } = a,
        { spaceId, assignmentId } = req.params;
      const { content, share, version } = req.body;
      checkOwner(req.headers['x-expected-user'], studentId);
      return db.$transaction(async (tx) => {
        await lockSpace(tx, tenantId, spaceId);
        await lockActiveMember(tx, a, spaceId, studentId, 'STUDENT');
        const task = await tx.assignment.findFirst({
          where: { id: assignmentId, tenantId, spaceId },
          select: { isOpen: true },
        });
        if (!task) denied();
        if (!task.isOpen) conflict('ASSIGNMENT_CLOSED');
        const scope = { tenantId, spaceId, assignmentId, studentId },
          where = { ...scope, slot: 'draft' };
        const current = await tx.studioRevision.findFirst({
          where,
          select: { id: true, ...editable },
        });
        const same =
          current && JSON.stringify(board.parse(current.content)) === JSON.stringify(content);
        if (version !== (current?.version ?? 0)) {
          if (!same) conflict('DRAFT_CHANGED');
          // A lost response to a combined save/share can be replayed. Only
          // acknowledge the snapshot already created by that revision, never
          // publish a new one on the strength of an outdated confirmation.
          if (share) {
            if (
              !current ||
              current.version !== version + 1 ||
              !(await tx.studioRevision.count({
                where: { ...scope, slot: 'share-' + current.version },
              }))
            )
              conflict('DRAFT_CHANGED');
            return revision.parse({ ...current, updatedAt: current.updatedAt.toISOString() });
          }
        }
        const next = same
          ? current
          : current
            ? await tx.studioRevision.update({
                where: { id: current.id },
                data: { version: { increment: 1 }, content },
              })
            : await tx.studioRevision.create({ data: { ...where, content, version: 1 } });
        if (share) {
          const slot = 'share-' + next.version;
          if (!(await tx.studioRevision.count({ where: { ...scope, slot } }))) {
            const saved = await tx.studioRevision.create({
              data: { ...scope, slot, version: next.version, content },
            });
            await appendAudit(
              tx,
              'TEACHING_SNAPSHOT_SHARED',
              req.id,
              tenantId,
              studentId,
              saved.id,
            );
          }
        }
        return revision.parse({ ...next, updatedAt: next.updatedAt.toISOString() });
      });
    },
  );
  app.get(
    bySpace + '/teaching-snapshots',
    { schema: { ...secure, params: spaceParams, response: { 200: entry.array(), ...errors } } },
    async (req) => {
      const a = await actor(req, 'TEACHER', 'STUDENT'),
        { spaceId } = req.params,
        { tenantId } = a;
      return db.$transaction(async (tx) => {
        if (a.role === 'TEACHER') await teacherSpace(tx, a, spaceId);
        else {
          await lockSpace(tx, tenantId, spaceId);
          await lockActiveMember(tx, a, spaceId, a.userId, 'STUDENT');
        }
        const scope = {
          spaceId,
          tenantId,
          ...(a.role === 'STUDENT' ? { studentId: a.userId } : {}),
        };
        const base = {
          member: { select: { user: { select: { displayName: true } } } },
          assignment: { select: { title: true } },
        } as const;
        const visible = await tx.studioRevision.findMany({
          where: { ...scope, slot: { startsWith: 'share-' } },
          select: { ...base, updatedAt: true, content: true },
        });
        const submitted = await tx.submission.findMany({
          where: { ...scope, workflowRunId: { not: null } },
          select: { ...base, submittedAt: true, workflowRun: { select: { intentSnapshot: true } } },
        });
        const rows = visible.map((r) =>
          entry.parse({
            author: r.member.user.displayName,
            assignment: r.assignment.title,
            at: r.updatedAt.toISOString(),
            content: r.content,
            source: 'TEACHING',
          }),
        );
        for (const r of submitted) {
          const value = z.object({ board }).safeParse(r.workflowRun?.intentSnapshot);
          if (value.success)
            rows.push(
              entry.parse({
                author: r.member.user.displayName,
                assignment: r.assignment.title,
                at: r.submittedAt.toISOString(),
                content: value.data.board,
                source: 'SUBMISSION',
              }),
            );
        }
        await appendAudit(tx, 'TEACHING_SNAPSHOTS_READ', req.id, tenantId, a.userId, spaceId);
        return rows.sort((l, r) => r.at.localeCompare(l.at));
      });
    },
  );
}
