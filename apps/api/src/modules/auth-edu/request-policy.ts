import type { FastifyInstance } from 'fastify';
import { ApiError } from './session.js';
export function installRequestPolicy(app: FastifyInstance) {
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
}
