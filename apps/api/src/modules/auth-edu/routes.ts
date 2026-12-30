import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ApiErrorSchema,
  LoginRequestSchema,
  OpsLoginRequestSchema,
  LoginResponseSchema,
  SpaceViewSchema,
  RunViewSchema,
  HandoverSchema,
  SupplementSchema,
  GradeSubmissionSchema,
  IdResultSchema,
  type StorageAdapter,
} from '@campus-ai/shared';
import { Readable } from 'node:stream';
import {
  checkedDownload,
  downloadBudget,
  IntegrityError,
} from '../../adapters/storage/download.js';
import { isMissingFile } from '../../adapters/storage/local.js';
import { appendAudit } from '../observability-audit/audit.js';
import { registerLedgerRoutes } from './ledger-routes.js';
import { registerMetrics } from '../ops/metrics.js';
import { registerOpsRoutes } from '../ops/routes.js';
import { registerCallback } from '../workflow/callback.js';
import { readableAsset, readRun, readSpace, requireAction } from './access.js';
import type { PolicyFactory } from './ability.js';
import {
  approveSupplement,
  closeTicket,
  gradeSubmission,
  handover,
  registerSupplement,
} from './education.js';
import { configuredTenant } from './auth-security.js';
import { registerAccountRoutes } from './account-routes.js';
import { ApiError, login, logout, requireSession, sessionCookie } from './session.js';

const errors = {
  400: ApiErrorSchema,
  401: ApiErrorSchema,
  403: ApiErrorSchema,
  409: ApiErrorSchema,
};
const auth = { tags: ['auth'] };
const secured = { security: [{ cookieSession: [] }] };
const edu = { ...secured, tags: ['education'] };
const id = z.string().min(1).max(160);
const spaceParams = z.object({ spaceId: id });
const mutation = { 200: IdResultSchema, ...errors };

export async function registerRoutes(
  instance: FastifyInstance,
  db: PrismaClient,
  storage: StorageAdapter,
  policyFor: PolicyFactory,
  callback: { account: string; secret?: string },
  patrolEnv: NodeJS.ProcessEnv,
) {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const who = async (request: FastifyRequest) => {
    const actor = await requireSession(db, request.headers.cookie);
    return { actor, policy: policyFor(actor.role) };
  };
  app.addHook('onRequest', async (req, reply) => {
    reply.header('cache-control', 'private, no-store');
    if (
      /^\/api\/v1\/(ops\/)?auth\//.test(req.url) &&
      (req.headers['x-tenant-id'] !== undefined ||
        req.headers['x-tenant-code'] !== undefined ||
        Object.keys(req.query as object).some((key) => /^tenant(id|code)$/i.test(key)))
    ) {
      throw new ApiError(400, 'INVALID_REQUEST');
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) return reply.code(error.status).send({ code: error.code });
    if (
      error instanceof Error &&
      'statusCode' in error &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= 400 &&
      error.statusCode < 500
    )
      return reply.code(error.statusCode).send({ code: 'INVALID_REQUEST' });
    if (/^\/api\/v1\/(ops\/)?auth\//.test(request.url))
      request.log.error('Authentication operation failed');
    else request.log.error({ err: error }, 'request failed');
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  });
  await registerCallback(instance, db, callback);
  await registerAccountRoutes(instance, db);
  const fixture = !configuredTenant();
  const tenantCode = z.string().trim().min(1).max(128);
  for (const channel of ['campus', 'ops'] as const)
    app.post(
      channel === 'campus' ? '/api/v1/auth/login' : '/api/v1/ops/auth/login',
      {
        schema: {
          ...auth,
          body: fixture
            ? channel === 'campus'
              ? LoginRequestSchema.extend({ tenantCode })
              : OpsLoginRequestSchema.extend({ tenantCode: tenantCode.optional() })
            : LoginRequestSchema,
          response: { 200: LoginResponseSchema, ...errors, 429: ApiErrorSchema },
        },
      },
      async (req, reply) => {
        const session = await login(db, req.body, req.id, channel, req.ip);
        reply.header('set-cookie', sessionCookie(session.token));
        return { user: session.user };
      },
    );
  app.get(
    '/api/v1/auth/me',
    { schema: { ...auth, ...secured, response: { 200: LoginResponseSchema, ...errors } } },
    async (req, reply) => ({
      user: await requireSession(
        db,
        req.headers.cookie,
        (cookie) => reply.header('set-cookie', cookie),
        false,
        'account',
      ),
    }),
  );
  app.post(
    '/api/v1/auth/renew',
    {
      schema: {
        ...auth,
        ...secured,
        body: z.object({}).strict(),
        response: { 200: LoginResponseSchema, ...errors },
      },
    },
    async (req, reply) => ({
      user: await requireSession(
        db,
        req.headers.cookie,
        (cookie) => reply.header('set-cookie', cookie),
        true,
        'account',
      ),
    }),
  );
  app.post(
    '/api/v1/auth/logout',
    { schema: { ...auth, ...secured, response: { 204: z.null(), ...errors } } },
    async (req, reply) => {
      await logout(db, req.id, req.headers.cookie);
      return reply.header('set-cookie', sessionCookie()).code(204).send(null);
    },
  );
  app.get(
    '/api/v1/spaces/:spaceId',
    { schema: { ...edu, params: spaceParams, response: { 200: SpaceViewSchema, ...errors } } },
    async (req) => {
      const { actor, policy } = await who(req);
      return db.$transaction((tx) => readSpace(tx, actor, policy, req.params.spaceId), {
        isolationLevel: 'RepeatableRead',
      });
    },
  );
  app.get(
    '/api/v1/workflows/runs/:runId',
    {
      schema: {
        ...edu,
        params: z.object({ runId: id }),
        response: { 200: RunViewSchema, ...errors },
      },
    },
    async (req) => {
      const { actor, policy } = await who(req);
      const run = await readRun(db, actor, policy, req.params.runId);
      if (actor.role === 'PLATFORM_OPS')
        await appendAudit(db, 'OPS_RUN_READ', req.id, actor.tenantId, actor.userId, run.id);
      return run;
    },
  );
  app.post(
    '/api/v1/ops/tickets/:ticketId/close',
    { schema: { ...edu, params: z.object({ ticketId: id }), response: mutation } },
    async (req) => {
      const { actor, policy } = await who(req);
      requireAction(policy, 'close', 'OpsTicket');
      return db.$transaction((tx) => closeTicket(tx, actor, req.params.ticketId, req.id));
    },
  );
  const downloads = downloadBudget(patrolEnv);
  app.get(
    '/api/v1/assets/:assetId/content',
    {
      schema: {
        ...edu,
        params: z.object({ assetId: id }),
        querystring: z.object({ preview: z.literal('1').optional() }),
        response: {
          200: z.instanceof(Readable).describe('Binary object content'),
          413: ApiErrorSchema,
          429: ApiErrorSchema,
          503: ApiErrorSchema,
          404: ApiErrorSchema,
          ...errors,
        },
      },
    },
    async (req, reply) => {
      const { actor, policy } = await who(req);
      const asset = await readableAsset(db, actor, policy, req.params.assetId);
      const length = Number(asset.byteLength);
      const slot = downloads.acquire(length);
      const report = () => req.log.info(downloads.snapshot(), 'Download counters');
      if (typeof slot === 'number') {
        report();
        return reply.code(slot).send({ code: slot === 413 ? 'ASSET_TOO_LARGE' : 'DOWNLOAD_LIMIT' });
      }
      const controller = new AbortController();
      const { signal } = controller;
      const timer = setTimeout(() => {
        controller.abort();
        if (reply.raw.headersSent && !reply.raw.writableFinished) reply.raw.destroy();
      }, downloads.timeoutMs);
      const release = () => {
        clearTimeout(timer);
        reply.raw.off('close', release);
        reply.raw.off('finish', release);
        slot.release(reply.raw.writableFinished && reply.raw.statusCode === 200);
        controller.abort();
        report();
      };
      reply.raw.once('close', release);
      reply.raw.once('finish', release);
      let stream: Readable;
      try {
        if (reply.raw.destroyed) {
          release();
          return reply;
        }
        stream = await checkedDownload(
          storage,
          asset.objectKey,
          length,
          asset.sha256,
          signal,
          slot.count,
        );
        signal.throwIfAborted();
        await appendAudit(
          db,
          'ASSET_READ',
          req.id,
          actor.tenantId,
          actor.userId,
          req.params.assetId,
        );
        signal.throwIfAborted();
      } catch (error) {
        if (reply.raw.destroyed) return reply;
        if (isMissingFile(error) || (error as Error)?.name === 'NoSuchKey')
          return reply.code(404).send({ code: 'OBJECT_MISSING' });
        if (error instanceof IntegrityError)
          return reply.code(409).send({ code: 'OBJECT_INTEGRITY' });
        return reply.code(503).send({ code: 'DOWNLOAD_UNAVAILABLE' });
      }
      const inline =
        req.query.preview === '1' &&
        /^(image\/(png|jpeg|webp|gif|avif)|video\/(mp4|webm)|audio\/(mpeg|wav|ogg))$/.test(
          asset.contentType,
        );
      return reply
        .header('content-length', length)
        .header('content-disposition', inline ? 'inline' : 'attachment')
        .header('x-content-type-options', 'nosniff')
        .type(inline ? asset.contentType : 'application/octet-stream')
        .send(stream);
    },
  );
  app.post(
    '/api/v1/spaces/:spaceId/supplements',
    { schema: { ...edu, params: spaceParams, body: SupplementSchema, response: mutation } },
    async (req) => {
      const { actor, policy } = await who(req);
      requireAction(policy, 'register', 'Supplement');
      return db.$transaction((tx) =>
        registerSupplement(
          tx,
          actor,
          req.params.spaceId,
          req.body.points,
          req.body.evidence,
          req.id,
        ),
      );
    },
  );
  app.post(
    '/api/v1/spaces/:spaceId/supplements/:requestId/approve',
    { schema: { ...edu, params: spaceParams.extend({ requestId: id }), response: mutation } },
    async (req) => {
      const { actor, policy } = await who(req);
      requireAction(policy, 'approve', 'Supplement');
      return db.$transaction((tx) =>
        approveSupplement(tx, actor, req.params.spaceId, req.params.requestId, req.id),
      );
    },
  );
  app.post(
    '/api/v1/spaces/:spaceId/submissions/:submissionId/review',
    {
      schema: {
        ...edu,
        params: spaceParams.extend({ submissionId: id }),
        body: GradeSubmissionSchema,
        response: mutation,
      },
    },
    async (req) => {
      const { actor, policy } = await who(req);
      requireAction(policy, 'grade', 'Review');
      const expected = req.headers['x-expected-user'];
      if (expected !== undefined && expected !== encodeURIComponent(actor.userId))
        throw new ApiError(403, 'FORBIDDEN');
      return db.$transaction((tx) =>
        gradeSubmission(tx, actor, req.params.spaceId, req.params.submissionId, req.body, req.id),
      );
    },
  );
  app.post(
    '/api/v1/spaces/:spaceId/handover',
    {
      schema: {
        ...edu,
        params: spaceParams,
        body: HandoverSchema,
        response: mutation,
      },
    },
    async (req) => {
      const { actor, policy } = await who(req);
      requireAction(policy, 'handover', 'Space');
      return db.$transaction((tx) =>
        handover(tx, actor, req.params.spaceId, req.body.newOwnerId, req.id),
      );
    },
  );
  registerLedgerRoutes(instance, db, policyFor, storage);
  registerOpsRoutes(instance, db, patrolEnv, storage);
  registerMetrics(instance, db);
}
