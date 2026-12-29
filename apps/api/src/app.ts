import './environment.js';
import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import { PrismaClient } from '@prisma/client';
import { nativePolicy, type PolicyFactory } from './modules/auth-edu/ability.js';
import { registerRoutes } from './modules/auth-edu/routes.js';
import { cookieName } from './modules/auth-edu/session.js';
import { createStorageAdapter } from './adapters/storage/index.js';
import swagger from '@fastify/swagger';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import {
  HealthResponseSchema,
  POINTS_PER_RMB,
  PlatformMetaResponseSchema,
  RoleSchema,
  SEMESTER_BUDGET_DEFAULTS,
  type AiGatewayProviderKind,
  type StorageAdapter,
  type StorageProviderKind,
} from '@campus-ai/shared';

export interface BuildAppOptions {
  db?: PrismaClient;
  patrolEnv?: NodeJS.ProcessEnv;
  policyFor?: PolicyFactory;
  storageProvider?: StorageProviderKind;
  storageAdapter?: StorageAdapter;
  aiGatewayProvider?: AiGatewayProviderKind;
  callback?: { account: string; secret?: string };
}

export async function buildApp(options: BuildAppOptions = {}) {
  const mode = process.env.NODE_ENV;
  const configured = options.aiGatewayProvider ?? process.env.AI_GATEWAY_PROVIDER;
  if (configured !== undefined && configured !== 'mock' && configured !== 'volcengine-ark')
    throw new Error('Unsupported AI_GATEWAY_PROVIDER');
  if (mode === 'production' && configured !== 'volcengine-ark')
    throw new Error('Production requires a real AI gateway');
  if (
    process.env.STORAGE_PROVIDER !== undefined &&
    !['local', 's3'].includes(process.env.STORAGE_PROVIDER)
  )
    throw new Error('Unsupported STORAGE_PROVIDER');
  const storageProvider: StorageProviderKind =
    options.storageAdapter?.provider ??
    options.storageProvider ??
    (process.env.STORAGE_PROVIDER === 's3' ? 's3' : 'local');
  const aiGatewayProvider: AiGatewayProviderKind =
    options.aiGatewayProvider ??
    (process.env.AI_GATEWAY_PROVIDER === 'volcengine-ark' ? 'volcengine-ark' : 'mock');

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
    requestIdHeader: false,
    logController: new LogController({ requestIdLogLabel: 'traceId', disableRequestLogging: true }),
    genReqId(req) {
      const trace = req.headers['x-trace-id'];
      return typeof trace === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(trace)
        ? trace
        : randomUUID();
    },
  }).withTypeProvider<ZodTypeProvider>();
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-trace-id', request.id);
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      components: {
        securitySchemes: { cookieSession: { type: 'apiKey', in: 'cookie', name: cookieName } },
      },
      info: {
        title: 'CampusAIStudio API',
        version: '0.1.0',
        description: '高校 AI 创作教务平台 OpenAPI 契约（严禁直接暴露 Prisma 实体类型）',
      },
    },
    transform(input) {
      const result = jsonSchemaTransform(input);
      const responses = result.schema?.response;
      if (!responses || typeof responses !== 'object') return result;
      for (const [status, schema] of Object.entries(responses)) {
        if (!schema || typeof schema !== 'object') continue;
        const headers: Record<string, { type: string; description: string }> = {
          'x-trace-id': { type: 'string', description: 'Request correlation ID' },
        };
        if (
          (['/api/v1/auth/login', '/api/v1/ops/auth/login'].includes(input.url) &&
            status === '200') ||
          (input.url === '/api/v1/auth/logout' && status === '204')
        ) {
          headers['Set-Cookie'] = {
            type: 'string',
            description: 'Sets or clears the HttpOnly, SameSite=Lax session cookie',
          };
        }
        Object.assign(schema, { headers });
        if (status === '204') Object.assign(schema, { type: 'null' });
        if (input.url === '/api/v1/assets/:assetId/content' && status === '200') {
          Object.assign(schema, {
            content: {
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            },
          });
        }
        if (input.url === '/api/v1/ledger/export.csv' && status === '200')
          Object.assign(schema, { content: { 'text/csv': { schema: { type: 'string' } } } });
      }
      return result;
    },
  });

  app.get(
    '/health',
    {
      schema: {
        tags: ['system'],
        summary: '服务健康检查',
        response: {
          200: HealthResponseSchema,
        },
      },
    },
    async () => ({
      status: 'ok' as const,
      service: 'campus-ai-api',
      timestamp: new Date().toISOString(),
      pointsPerRmb: POINTS_PER_RMB,
      storageProvider,
      aiGatewayProvider,
    }),
  );

  app.get(
    '/api/v1/meta',
    {
      schema: {
        tags: ['system'],
        summary: '获取平台计价与治理基线元信息',
        response: {
          200: PlatformMetaResponseSchema,
        },
      },
    },
    async () => ({
      name: 'CampusAIStudio',
      pointsPerRmb: POINTS_PER_RMB,
      defaultSemesterPoolPoints: SEMESTER_BUDGET_DEFAULTS.totalPoolPoints,
      circuitBreakerPercent: SEMESTER_BUDGET_DEFAULTS.circuitBreakerPercent,
      maxConcurrentTasksPerStudent: SEMESTER_BUDGET_DEFAULTS.maxConcurrentTasksPerStudent,
      roles: [...RoleSchema.options],
    }),
  );

  const storage =
    options.storageAdapter ??
    createStorageAdapter({ ...process.env, STORAGE_PROVIDER: storageProvider });
  const db = options.db ?? new PrismaClient();
  if (!options.db) app.addHook('onClose', async () => db.$disconnect());
  await app.register(async (scope) =>
    registerRoutes(
      scope,
      db,
      storage,
      options.policyFor ?? nativePolicy,
      options.callback ?? {
        account: process.env.PROVIDER_ACCOUNT || aiGatewayProvider,
        secret: process.env.PROVIDER_CALLBACK_SECRET,
      },
      options.patrolEnv ?? process.env,
    ),
  );

  app.get('/openapi.json', async () => app.swagger());

  await app.ready();
  return app;
}
