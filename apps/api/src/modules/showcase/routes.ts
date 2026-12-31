import { Prisma, type PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type { StorageAdapter, SessionUser } from '@campus-ai/shared';
import { z } from 'zod';
import { COPY } from '@campus-ai/shared';
import { ApiError, requireSession } from '../auth-edu/session.js';
import { configuredTenant } from '../auth-edu/auth-security.js';
import { generatedMedia } from '../auth-edu/media.js';
import { lockSpace } from '../auth-edu/access.js';
import { appendAudit } from '../observability-audit/audit.js';
import { serve, type Media, type Budget } from './stream.js';

const key = z.string().min(1).max(160);
const anonymous = '匿名';
const credit = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{M} ·.'’-]+$/u);
const input = z
  .object({ submissionId: key, assetId: key, authorCredit: credit.optional() })
  .strict();

type Identity = { displayName: string; account: string; id: string };
function publicTitle(title: string, user: Identity, legacy?: string) {
  const fold = (value: string) =>
    value
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s\p{Cf}]+/gu, '');
  const text = fold(title);
  return [user.displayName, user.account, user.id, legacy].some(
    (value) => value && text.includes(fold(value)),
  ) || /@|\d{5,}|[a-z]\d{3,}/.test(text)
    ? '作品'
    : title;
}
function publicCredit(value: unknown, user: Identity) {
  const result = credit.safeParse(value);
  if (!result.success) return null;
  const name = result.data.toLowerCase();
  return [user.account, user.id].some((v) => name.includes(v.toLowerCase())) ? null : result.data;
}
const root = '/api/v1/showcase',
  publicRoot = '/api/v1/public/showcase';
const joins = Prisma.sql`
 FROM "Submission" b
 JOIN "WorkflowRun" r ON (r."tenantId",r."spaceId",r."assignmentId",r."studentId",r.id)=
 (b."tenantId",b."spaceId",b."assignmentId",b."studentId",b."workflowRunId")
 JOIN "NodeRun" n ON (n."tenantId",n."workflowRunId")=(r."tenantId",r.id)
 JOIN "AssetObject" a ON (a."tenantId",a."nodeRunId")=(n."tenantId",n.id)
 JOIN "Space" s ON (s."tenantId",s.id)=(b."tenantId",b."spaceId")`;
const valid = Prisma.sql`${generatedMedia} AND a."contentType" NOT LIKE 'audio/%'`;
const published = Prisma.sql`${joins} JOIN "ShowcaseWork" p ON
 (p."tenantId",p."submissionId",p."assetId")=(b."tenantId",b.id,a.id)
 JOIN "User" u ON (u."tenantId",u.id)=(b."tenantId",b."studentId") JOIN "Tenant" t ON t.id=p."tenantId" WHERE ${valid}`;
type Work = {
  id: string;
  submissionId: string;
  title: string;
  authorName: string;
  authorCredit: string | null;
  student: Identity;
  year: number;
  mediaType: string;
};
async function editor(db: PrismaClient, req: FastifyRequest) {
  const actor = await requireSession(db, req.headers.cookie);
  const expected = req.headers['x-expected-user'];
  if (
    (expected !== undefined && expected !== encodeURIComponent(actor.userId)) ||
    !['TEACHER', 'SCHOOL_ADMIN'].includes(actor.role)
  )
    throw new ApiError(403, 'FORBIDDEN');
  return actor;
}
async function change(
  db: PrismaClient,
  actor: SessionUser,
  trace: string,
  submissionId: string,
  assetId?: string,
  authorCredit?: string,
) {
  const { tenantId, userId } = actor;
  return db.$transaction(async (tx) => {
    const sub = await tx.submission.findFirst({
      where: { tenantId, id: submissionId },
      include: { assignment: true, member: { include: { user: true } } },
    });
    if (!sub) return null;
    const space = await lockSpace(tx, tenantId, sub.spaceId, true);
    if (actor.role === 'TEACHER' && space.ownerId !== userId) throw new ApiError(403, 'FORBIDDEN');
    const where = { tenantId, submissionId };
    if (assetId) {
      const [item] = await tx.$queryRaw<{ contentType: string }[]>`SELECT a."contentType" ${joins}
 WHERE b."tenantId"=${tenantId} AND b.id=${submissionId} AND a.id=${assetId} AND ${valid}`;
      if (!item) return null;
      const data = {
        assetId,
        title: publicTitle(sub.assignment.title, sub.member.user),
        authorName: anonymous,
        authorCredit: publicCredit(authorCredit, sub.member.user),
        year: sub.submittedAt.getUTCFullYear(),
        mediaType: item.contentType.split('/')[0]!,
        publishedById: userId,
        publishedAt: new Date(),
      };
      await tx.showcaseWork.upsert({
        where: { tenantId_submissionId: where },
        create: { ...where, ...data },
        update: data,
      });
    } else if (!(await tx.showcaseWork.deleteMany({ where })).count) return null;
    await appendAudit(
      tx,
      assetId ? 'SHOWCASE_PUBLISH' : 'SHOWCASE_WITHDRAW',
      trace,
      tenantId,
      userId,
      submissionId,
    );
    return { id: submissionId };
  });
}
export function registerShowcase(
  instance: FastifyInstance,
  db: PrismaClient,
  storage: StorageAdapter,
  budget: Budget,
) {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  app.get(publicRoot, async () => {
    const rows = await db.$queryRaw<
      Work[]
    >`SELECT p.id,p."submissionId",p.title,p."authorName",p."authorCredit",p.year,p."mediaType",
    json_build_object('id',u.id,'account',u.account,'displayName',u."displayName") AS student ${published}
 AND t.code=${configuredTenant() ?? ''} ORDER BY p."sortOrder",p."publishedAt" DESC,p.id`;
    return rows.map(({ student, authorCredit, authorName, title, ...row }) => {
      const mediaUrl = publicRoot + '/' + encodeURIComponent(row.id) + '/media';
      return {
        ...row,
        title: publicTitle(title, student, authorName),
        authorName: publicCredit(authorCredit, student) ?? anonymous,
        mediaUrl,
        posterUrl: row.mediaType === 'image' ? mediaUrl : null,
      };
    });
  });
  app.get(
    publicRoot + '/:id/media',
    { schema: { params: z.object({ id: key }) } },
    async (req, reply) => {
      const [asset] = await db.$queryRaw<
        Media[]
      >`SELECT a."objectKey",a."byteLength",a.sha256,a."contentType" ${published}
 AND t.code=${configuredTenant() ?? ''} AND p.id=${req.params.id}`;
      if (!asset) return reply.code(404).send();
      return serve(storage, budget, asset, req.headers.range, reply);
    },
  );
  app.get(root + '/published', async (req) => {
    const actor = await requireSession(db, req.headers.cookie);
    const rows = await db.$queryRaw<
      { submissionId: string }[]
    >`SELECT p."submissionId" ${published} AND p."tenantId"=${actor.tenantId}`;
    return rows.map((row) => row.submissionId);
  });
  app.post(root, { schema: { body: input } }, async (req, reply) => {
    const actor = await editor(db, req);
    return (
      (await change(
        db,
        actor,
        req.id,
        req.body.submissionId,
        req.body.assetId,
        req.body.authorCredit,
      )) ?? reply.code(404).send()
    );
  });
  app.delete(
    root + '/:submissionId',
    { schema: { params: z.object({ submissionId: key }) } },
    async (req, reply) => {
      const actor = await editor(db, req);
      return (await change(db, actor, req.id, req.params.submissionId)) ?? reply.code(404).send();
    },
  );
  registerCandidates(instance, db, storage, budget);
}

function registerCandidates(
  instance: FastifyInstance,
  db: PrismaClient,
  storage: StorageAdapter,
  budget: Budget,
) {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  async function admin(req: FastifyRequest) {
    const actor = await editor(db, req);
    if (actor.role !== 'SCHOOL_ADMIN') throw new ApiError(403, 'FORBIDDEN');
    return actor;
  }
  app.get(root + '/candidates', async (req) => {
    const { tenantId: tenant } = await admin(req);
    return db.$queryRaw`SELECT DISTINCT ON(b.id) b.id,b."spaceId",b."assignmentId",a.id AS "assetId",a."contentType",u."displayName",
 CASE WHEN g.id IS NULL THEN 'PENDING' WHEN starts_with(g.comment,${COPY.screening.returnPrefix}) THEN 'RETURNED' ELSE 'REVIEWED' END AS status
 ${joins} LEFT JOIN "SubmissionReview" g ON (g."tenantId",g."spaceId",g."submissionId")=(b."tenantId",b."spaceId",b.id) JOIN "User" u ON (u."tenantId",u.id)=(b."tenantId",b."studentId")
 WHERE b."tenantId"=${tenant} AND ${valid} ORDER BY b.id,n."stepIndex" DESC,a.id`;
  });
  app.get(
    root + '/candidates/:id/:asset',
    { schema: { params: z.object({ id: key, asset: key }) } },
    async (req, reply) => {
      const { tenantId: tenant, userId } = await admin(req);
      const [asset] = await db.$queryRaw<
        Media[]
      >`SELECT a."objectKey",a."byteLength",a.sha256,a."contentType" ${joins}
 WHERE b."tenantId"=${tenant} AND b.id=${req.params.id} AND a.id=${req.params.asset} AND ${valid}`;
      if (!asset) return reply.code(404).send();
      await appendAudit(db, 'SHOWCASE_PREVIEW', req.id, tenant, userId, req.params.id);
      return serve(storage, budget, asset, req.headers.range, reply);
    },
  );
}
