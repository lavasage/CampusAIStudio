import type { PrismaClient } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  ApiErrorSchema,
  AuthPasswordSchema,
  AuthContactSchema,
  AuthSecuritySchema,
  ChallengeRequestSchema,
  LoginResponseSchema,
  LoginCodeSchema,
} from '@campus-ai/shared';
import { registerAppeals } from '../appeals/routes.js';
import { configuredTenant, requireContact, ApiError } from './auth-security.js';
import { verificationConfig, challenge } from './verification.js';
import {
  loginCode,
  registerStudent,
  changePassword,
  updateContacts,
  studentAccount,
} from './account.js';
import { requireSession, sessionCookie } from './session.js';

export async function registerAccountRoutes(instance: FastifyInstance, db: PrismaClient) {
  registerAppeals(instance, db);
  const code = configuredTenant();
  if (!code) return; // Multi-tenant legacy fixtures do not expose self-service registration.
  const tenant = await db.tenant.findUnique({ where: { code }, select: { id: true, name: true } });
  if (!tenant) throw new Error('Unknown CAS_TENANT_CODE');
  const config = verificationConfig(process.env);
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const auth = { tags: ['auth'] };
  const secured = { ...auth, security: [{ cookieSession: [] }] };
  const errors = {
    400: ApiErrorSchema,
    401: ApiErrorSchema,
    403: ApiErrorSchema,
    409: ApiErrorSchema,
    429: ApiErrorSchema,
    503: ApiErrorSchema,
  };
  const ok = { 200: z.object({ ok: z.literal(true) }), ...errors };
  const who = async (req: FastifyRequest) => {
    const actor = await requireSession(db, req.headers.cookie, undefined, false, 'account');
    if (actor.tenantId !== tenant.id || actor.role !== 'STUDENT')
      throw new ApiError(403, 'FORBIDDEN');
    return actor;
  };
  app.post(
    '/api/v1/auth/challenges',
    {
      schema: {
        ...auth,
        body: ChallengeRequestSchema,
        response: { 200: z.object({ sent: z.literal(true) }), ...errors },
      },
    },
    async (req) => {
      const { contact, purpose } = req.body;
      const actor =
        purpose === 'REGISTER' || purpose === 'RESET' || purpose === 'LOGIN'
          ? undefined
          : await studentAccount(db, await who(req));
      return challenge(db, config, tenant.id, requireContact(contact), purpose, req.ip, actor);
    },
  );
  app.post(
    '/api/v1/auth/login-code',
    {
      schema: { ...auth, body: LoginCodeSchema, response: { 200: LoginResponseSchema, ...errors } },
    },
    async (req, reply) => {
      const session = await loginCode(db, tenant, config, req.body, req.id, req.ip);
      reply.header('set-cookie', sessionCookie(session.token));
      return { user: session.user };
    },
  );
  app.post(
    '/api/v1/auth/register',
    {
      schema: {
        ...auth,
        body: AuthPasswordSchema,
        response: { 200: LoginResponseSchema, ...errors },
      },
    },
    async (req, reply) => {
      const session = await registerStudent(db, tenant, config, req.body, req.id);
      reply.header('set-cookie', sessionCookie(session.token));
      return { user: session.user };
    },
  );
  for (const securedChange of [false, true]) {
    app.post(
      securedChange ? '/api/v1/auth/password' : '/api/v1/auth/reset',
      {
        schema: {
          ...(securedChange ? secured : auth),
          body: AuthPasswordSchema,
          response: ok,
        },
      },
      async (req, reply) => {
        const result = await changePassword(
          db,
          tenant.id,
          config,
          req.body,
          req.id,
          securedChange ? await who(req) : undefined,
          req.headers.cookie,
        );
        reply.header('set-cookie', sessionCookie());
        return result;
      },
    );
  }
  app.post(
    '/api/v1/auth/contacts',
    { schema: { ...secured, body: AuthContactSchema, response: ok } },
    async (req) => updateContacts(db, await who(req), config, req.body, req.id, req.headers.cookie),
  );
  app.get(
    '/api/v1/auth/security',
    { schema: { ...secured, response: { 200: AuthSecuritySchema, ...errors } } },
    async (req) => {
      const account = await studentAccount(db, await who(req));
      return {
        contacts: account.identities.map(({ channel, masked }) => ({
          channel: z.enum(['SMS', 'EMAIL']).parse(channel),
          masked,
        })),
        channels: { sms: !!config.SMS, email: !!config.EMAIL },
        simulated: config.simulated,
      };
    },
  );
}
