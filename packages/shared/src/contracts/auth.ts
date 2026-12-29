import { z } from 'zod';
import { RoleSchema } from '../rbac.js';
import { COPY } from '../copy/index.js';

export const LoginRequestSchema = z
  .object({
    account: z.string().trim().min(1, COPY.login.fields.account.required).max(254),
    password: z.string().min(1, COPY.login.fields.password.required).max(1024),
  })
  .strict();

const sessionText = z.string().trim().min(1);

export const OpsLoginRequestSchema = LoginRequestSchema;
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

export const VerificationPurposeSchema = z.enum([
  'REGISTER',
  'LOGIN',
  'RESET',
  'CHANGE_PASSWORD',
  'ADD_CONTACT',
  'CHANGE_OLD',
  'CHANGE_NEW',
]);
export type VerificationPurpose = z.infer<typeof VerificationPurposeSchema>;
const contact = z.string().trim().min(1).max(254);
const code = z.string().regex(/^\d{6}$/);
export const ChallengeRequestSchema = z
  .object({ contact, purpose: VerificationPurposeSchema })
  .strict();
export const LoginCodeSchema = z.object({ contact, code }).strict();
export type LoginCode = z.infer<typeof LoginCodeSchema>;
export const AuthPasswordSchema = z
  .object({
    contact,
    code,
    password: z.string().min(12).max(1024),
    confirmPassword: z.string().min(12).max(1024),
  })
  .strict()
  .refine((v) => v.password === v.confirmPassword && !!v.password.trim());
export const AuthContactSchema = z.union([
  z.object({ contact, code }).strict(),
  z.object({ contact, code, oldContact: contact, oldCode: code }).strict(),
]);
export const AuthSecuritySchema = z.object({
  contacts: z.array(z.object({ channel: z.enum(['SMS', 'EMAIL']), masked: z.string() })),
  channels: z.object({ sms: z.boolean(), email: z.boolean() }),
  simulated: z.boolean(),
});
export type AuthPassword = z.infer<typeof AuthPasswordSchema>;
export type AuthContact = z.infer<typeof AuthContactSchema>;

export type LoginRequest = z.infer<typeof LoginRequestSchema>;
export type SessionUser = z.infer<typeof SessionUserSchema>;
export type LoginResponse = z.infer<typeof LoginResponseSchema>;
