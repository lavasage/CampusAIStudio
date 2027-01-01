import {
  BudgetControlSchema,
  IdResultSchema,
  LoginRequestSchema,
  RosterRowSchema,
  SpaceListSchema,
} from '@campus-ai/shared';

// Derive Zod primitives from @campus-ai/shared without adding direct zod imports.
const baseString = SpaceListSchema.element.shape.name;
const baseBoolean = BudgetControlSchema.shape.paused;
const emptyObject = IdResultSchema.omit({ id: true });

export const SingleSchoolLoginSchema = LoginRequestSchema;
export type SingleSchoolLoginRequest = ReturnType<typeof SingleSchoolLoginSchema.parse>;

export const CHALLENGE_PURPOSES = [
  'LOGIN',
  'REGISTER',
  'RESET',
  'CHANGE_PASSWORD',
  'ADD_CONTACT',
  'CHANGE_OLD',
  'CHANGE_NEW',
] as const;
export type ChallengePurpose = (typeof CHALLENGE_PURPOSES)[number];

export const CONTACT_CHANNELS = ['SMS', 'EMAIL'] as const;
export type ContactChannel = (typeof CONTACT_CHANNELS)[number];

export const STUDENT_IDENTITY_STATUSES = [
  'UNBOUND',
  'PENDING',
  'VERIFIED',
  'REJECTED',
  'CONFLICT',
] as const;
export type StudentIdentityStatus = (typeof STUDENT_IDENTITY_STATUSES)[number];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^(?:\+?86)?1[3-9]\d{9}$|^\+[1-9]\d{6,15}$/;

export function detectContactChannel(raw: string): ContactChannel | null {
  const value = raw.trim();
  if (!value || value.length > 160) return null;
  if (EMAIL_RE.test(value)) return 'EMAIL';
  if (PHONE_RE.test(value.replace(/[\s-]/g, ''))) return 'SMS';
  return null;
}

export function normalizeContact(raw: string): string {
  const trimmed = raw.trim();
  const channel = detectContactChannel(trimmed);
  if (channel === 'EMAIL') return trimmed.toLowerCase();
  if (channel === 'SMS') return trimmed.replace(/[\s-]/g, '');
  return trimmed;
}

const INTERNAL_PLACEHOLDER_RE = /^~[a-z][a-z0-9_-]*:/i;

export function isInternalPlaceholder(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return INTERNAL_PLACEHOLDER_RE.test(raw.trim());
}

export function sanitizePublicIdentifier(raw: string | null | undefined, fallback = ''): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || isInternalPlaceholder(trimmed)) return fallback;
  return trimmed;
}

const contactField = baseString
  .trim()
  .min(3)
  .max(160)
  .refine((v) => detectContactChannel(v) !== null, { message: 'INVALID_CONTACT' });

const phoneContactField = baseString
  .trim()
  .min(3)
  .max(160)
  .refine((v) => detectContactChannel(v) === 'SMS', { message: 'INVALID_PHONE' });

const codeField = baseString.trim().min(4).max(16);
const newPasswordField = baseString.min(12).max(1024);

const purposeField = baseString.refine(
  (v): v is ChallengePurpose => (CHALLENGE_PURPOSES as readonly string[]).includes(v),
  { message: 'INVALID_PURPOSE' },
);

const channelField = baseString.refine(
  (v): v is ContactChannel => (CONTACT_CHANNELS as readonly string[]).includes(v),
  { message: 'INVALID_CHANNEL' },
);

const identityStatusField = baseString.refine(
  (v): v is StudentIdentityStatus => (STUDENT_IDENTITY_STATUSES as readonly string[]).includes(v),
  { message: 'INVALID_IDENTITY_STATUS' },
);

export const SendChallengeSchema = emptyObject
  .extend({
    contact: contactField,
    purpose: purposeField,
  })
  .strict();

export const ChallengeSentSchema = emptyObject
  .extend({
    sent: baseBoolean.refine((v) => v === true),
  })
  .passthrough();

export const OkResultSchema = emptyObject
  .extend({
    ok: baseBoolean.refine((v) => v === true),
  })
  .passthrough();

export const PasswordWithCodeSchema = emptyObject
  .extend({
    contact: contactField,
    code: codeField,
    password: newPasswordField,
    confirmPassword: newPasswordField,
  })
  .strict()
  .refine((v) => v.password === v.confirmPassword, { message: 'PASSWORD_MISMATCH' });

export const SmsLoginSchema = emptyObject
  .extend({
    contact: phoneContactField,
    code: codeField,
  })
  .strict();

export const AddBackupContactSchema = emptyObject
  .extend({
    contact: contactField,
    code: codeField,
  })
  .strict();

export const ReplaceContactSchema = emptyObject
  .extend({
    contact: contactField,
    code: codeField,
    oldContact: contactField,
    oldCode: codeField,
  })
  .strict();

export const MaskedContactSchema = emptyObject
  .extend({
    channel: channelField,
    masked: baseString.trim().min(1),
  })
  .passthrough();

export const AuthSecurityViewSchema = emptyObject
  .extend({
    contacts: MaskedContactSchema.array(),
    channels: emptyObject
      .extend({
        sms: baseBoolean,
        email: baseBoolean,
      })
      .passthrough(),
    simulated: baseBoolean,
  })
  .passthrough();

export const StudentIdentityViewSchema = emptyObject
  .extend({
    status: identityStatusField,
    studentNumber: baseString.nullable(),
    name: baseString.nullable(),
    reason: baseString.nullable(),
  })
  .passthrough();

export const SubmitStudentIdentitySchema = RosterRowSchema;

export type AuthSecurityView = ReturnType<typeof AuthSecurityViewSchema.parse>;
export type StudentIdentityView = ReturnType<typeof StudentIdentityViewSchema.parse>;
export type SubmitStudentIdentityInput = ReturnType<typeof SubmitStudentIdentitySchema.parse>;
