import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { ApiErrorSchema, IdentifierSchema as id } from '@campus-ai/shared';
import { ApiError } from '../auth-edu/session.js';
import { conflict, lockRunAndNodes } from '../ledger/locks.js';
import { alert } from './execution.js';

const callback = z
  .object({
    tenantId: id,
    providerAccount: id,
    eventId: id,
    nodeRunId: id,
    logicalAttempt: z.number().int().positive(),
    upstreamTaskId: id,
    status: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN']),
  })
  .strict();
type Callback = z.infer<typeof callback>;

async function receive(db: PrismaClient, event: Callback, traceId: string) {
  const { tenantId, providerAccount, eventId, nodeRunId, logicalAttempt, upstreamTaskId } = event;
  return db.$transaction(async (tx) => {
    const scope = await tx.nodeRun.findFirst({
      where: { tenantId, id: nodeRunId },
      select: { workflowRunId: true },
    });
    if (!scope) throw new ApiError(403, 'CALLBACK_BINDING');
    const run = await lockRunAndNodes(tx, tenantId, scope.workflowRunId);
    const node = await tx.nodeRun.findUniqueOrThrow({ where: { id: nodeRunId } });
    if (
      node.providerAccount !== providerAccount ||
      node.logicalAttempt !== logicalAttempt ||
      (node.upstreamTaskId && node.upstreamTaskId !== upstreamTaskId)
    )
      throw new ApiError(403, 'CALLBACK_BINDING');
    const logId = randomUUID();
    const inserted = await tx.$executeRaw`INSERT INTO "ProviderCallbackLog"
      (id,"tenantId","providerAccount","eventId","nodeRunId","logicalAttempt",payload,"traceId")
      VALUES (${logId},${tenantId},${providerAccount},${eventId},${nodeRunId},${logicalAttempt},${JSON.stringify(event)}::jsonb,${traceId})
      ON CONFLICT ("tenantId","providerAccount","eventId") DO NOTHING`;
    if (!inserted) {
      const prior = await tx.providerCallbackLog.findUniqueOrThrow({
        where: { tenantId_providerAccount_eventId: { tenantId, providerAccount, eventId } },
      });
      const previous = callback.parse(prior.payload);
      if (JSON.stringify(previous) !== JSON.stringify(event)) conflict('CALLBACK_EVENT_COLLISION');
      return { id: prior.id };
    }
    await tx.transactionalOutbox.create({
      data: {
        tenantId,
        aggregateType: 'ProviderCallbackLog',
        aggregateId: logId,
        eventType: 'PROVIDER_CALLBACK_RECEIVED',
        payloadJson: { nodeId: nodeRunId, logicalAttempt },
        traceId,
      },
    });
    if (!node.isActiveAttempt || node.accountingFinalized || run.accountingFinalized)
      return { id: logId };
    const opposite =
      event.status === 'SUCCEEDED'
        ? ['FAILED', 'CANCELLED']
        : event.status === 'UNKNOWN'
          ? []
          : ['SUCCEEDED'];
    const conflictDetected =
      node.conflictDetected ||
      (opposite.length > 0 &&
        ((opposite.includes('SUCCEEDED') && node.transferPlan !== null) ||
          !!(await tx.providerCallbackLog.findFirst({
            where: {
              tenantId,
              nodeRunId,
              logicalAttempt,
              OR: opposite.map((status) => ({ payload: { path: ['status'], equals: status } })),
            },
            select: { id: true },
          }))));
    if (
      !conflictDetected &&
      (node.status === 'DELIVERED_PENDING_FINAL' || node.settlementSubstatus !== 'NORMAL')
    )
      return { id: logId };
    await tx.nodeRun.update({
      where: { id: node.id },
      data: {
        upstreamTaskId,
        evidenceVersion: { increment: 1 },
        // Invalidate a poll already in flight. An in-flight PUT keeps its transfer lease until expiry.
        workerLeaseExpiresAt: null,
        workerLeaseOwner: null,
        ...(conflictDetected && { conflictDetected: true, status: 'UNKNOWN_TIMEOUT' }),
      },
    });
    if (conflictDetected) {
      await tx.workflowRun.update({ where: { id: run.id }, data: { status: 'UNKNOWN_TIMEOUT' } });
      await alert(tx, node, traceId, 'CONFLICTING_PROVIDER_EVIDENCE');
    }
    return { id: logId };
  });
}

export function registerCallback(
  app: FastifyInstance,
  db: PrismaClient,
  config: { account: string; secret?: string },
) {
  // Scope the raw-body parser to this route. Sign the exact bytes received on the wire.
  return app.register(async (scope) => {
    const raw = new WeakMap<FastifyRequest, Buffer>();
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
      raw.set(req, bytes);
      try {
        done(null, JSON.parse(bytes.toString('utf8')));
      } catch {
        done(new ApiError(400, 'INVALID_JSON'));
      }
    });
    scope.withTypeProvider<ZodTypeProvider>().post(
      '/api/v1/providers/:account/callback',
      {
        schema: {
          tags: ['workflow'],
          params: z.object({ account: id }),
          body: callback,
          response: {
            200: z.object({ id }),
            400: ApiErrorSchema,
            401: ApiErrorSchema,
            403: ApiErrorSchema,
            409: ApiErrorSchema,
          },
        },
      },
      async (req) => {
        const signature = req.headers['x-provider-signature'];
        if (
          !config.secret ||
          req.params.account !== config.account ||
          req.body.providerAccount !== config.account ||
          typeof signature !== 'string' ||
          !/^[\da-f]{64}$/i.test(signature) ||
          !timingSafeEqual(
            Buffer.from(signature, 'hex'),
            createHmac('sha256', config.secret).update(raw.get(req)!).digest(),
          )
        )
          throw new ApiError(401, 'INVALID_PROVIDER_SIGNATURE');
        return receive(db, req.body, req.id);
      },
    );
  });
}
