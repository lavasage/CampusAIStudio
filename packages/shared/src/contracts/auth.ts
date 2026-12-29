import { z } from 'zod';
import { RoleSchema } from '../rbac.js';
import { COPY } from '../copy/index.js';

export const LoginRequestSchema = z
  .object({
    tenantCode: z.string().trim().min(1, COPY.login.fields.tenantCode.required).max(128),
    account: z.string().trim().min(1, COPY.login.fields.account.required).max(128),
    password: z.string().min(1, COPY.login.fields.password.required).max(1024),
  })
  .strict();

const sessionText = z.string().trim().min(1);

export const OpsLoginRequestSchema = LoginRequestSchema.partial({ tenantCode: true });
export type OpsLoginRequest = z.infer<typeof OpsLoginRequestSchema>;

export const SessionUserSchema = z.object({
  userId: sessionText,
  tenantId: sessionText,
  tenantName: sessionText,
  account: sessionText,
  displayName: sessionText,
  role: RoleSchema,
});

// The same-origin API establishes the session via a cookie and returns its public identity.
export const LoginResponseSchema = z.object({ user: SessionUserSchema });
export const ApiErrorSchema = z.object({ code: z.string() });

export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type SessionUser = z.infer<typeof SessionUserSchema>;
export type LoginResponse = z.infer<typeof LoginResponseSchema>;
