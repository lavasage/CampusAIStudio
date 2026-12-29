import { ApiErrorSchema, COPY, LoginResponseSchema, type SessionUser } from '@campus-ai/shared';
import { api, RequestError } from './adapters/http.js';
import {
  AddBackupContactSchema,
  AuthSecurityViewSchema,
  ChallengeSentSchema,
  OkResultSchema,
  PasswordWithCodeSchema,
  ReplaceContactSchema,
  SendChallengeSchema,
  SingleSchoolLoginSchema,
  StudentIdentityViewSchema,
  SubmitStudentIdentitySchema,
  normalizeContact,
  type AuthSecurityView,
  type ChallengePurpose,
  type SingleSchoolLoginRequest,
  type StudentIdentityView,
} from './adapters/auth-contracts.js';

export type SingleSchoolLoginFieldCopy = {
  readonly account: { readonly required: string };
  readonly password: { readonly required: string };
};

export type SingleSchoolLoginResult =
  | { status: 'invalid'; errors: Partial<Record<keyof SingleSchoolLoginRequest, string[]>> }
  | { status: 'error'; message: string }
  | { status: 'authenticated'; user: SessionUser };

export type SingleSchoolLoginState = SingleSchoolLoginResult | { status: 'idle' | 'submitting' };

const loginFieldKeys = SingleSchoolLoginSchema.keyof();

export function validateSingleSchoolLogin(
  values: SingleSchoolLoginRequest,
  fieldCopy: SingleSchoolLoginFieldCopy = COPY.login.fields,
) {
  const result = SingleSchoolLoginSchema.safeParse(values);
  if (result.success) return { status: 'valid' as const, data: result.data };

  const { fieldErrors } = result.error.flatten((issue) => {
    const field = loginFieldKeys.safeParse(issue.path[0]);
    return field.success && issue.code === 'too_small' && issue.minimum === 1
      ? fieldCopy[field.data].required
      : COPY.errors.login.invalidRequest;
  });
  return { status: 'invalid' as const, errors: fieldErrors };
}

function loginErrorForStatus(status: number) {
  switch (status) {
    case 400:
    case 422:
      return COPY.errors.login.invalidRequest;
    case 401:
      return COPY.errors.login.invalidCredentials;
    case 403:
      return COPY.errors.login.accountDisabled;
    case 404:
    case 405:
    case 501:
      return COPY.errors.login.endpointUnavailable;
    case 429:
      return COPY.errors.login.rateLimited;
    default:
      return COPY.errors.login.serviceUnavailable;
  }
}

export async function submitSingleSchoolLogin(
  values: SingleSchoolLoginRequest,
  onSubmitting: () => void,
  fieldCopy: SingleSchoolLoginFieldCopy = COPY.login.fields,
): Promise<SingleSchoolLoginResult> {
  const request = validateSingleSchoolLogin(values, fieldCopy);
  if (request.status === 'invalid') return request;

  onSubmitting();
  const invalidResponse = COPY.errors.login.invalidResponse;
  try {
    const response = await fetch('/api/v1/auth/login', {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify(request.data),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const error = ApiErrorSchema.safeParse(await response.json().catch(() => null));
      return {
        status: 'error',
        message:
          error.data?.code === 'OPS_CHANNEL_REQUIRED'
            ? COPY.errors.login.opsRequired
            : loginErrorForStatus(response.status),
      };
    }

    const session = LoginResponseSchema.safeParse(await response.json());
    if (!session.success) return { status: 'error', message: invalidResponse };
    return { status: 'authenticated', user: session.data.user };
  } catch (error) {
    if (error instanceof SyntaxError) return { status: 'error', message: invalidResponse };
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      return { status: 'error', message: COPY.errors.login.timeout };
    }
    return { status: 'error', message: COPY.errors.login.network };
  }
}

export async function requestChallenge(
  contact: string,
  purpose: ChallengePurpose,
  signal?: AbortSignal,
) {
  const body = SendChallengeSchema.parse({ contact: normalizeContact(contact), purpose });
  return api('/auth/challenges', ChallengeSentSchema, { body, post: true, signal });
}

export async function submitRegister(
  input: { contact: string; code: string; password: string; confirmPassword: string },
  signal?: AbortSignal,
) {
  const body = PasswordWithCodeSchema.parse({
    ...input,
    contact: normalizeContact(input.contact),
  });
  return api('/auth/register', LoginResponseSchema, { body, post: true, signal });
}

export async function submitPasswordReset(
  input: { contact: string; code: string; password: string; confirmPassword: string },
  signal?: AbortSignal,
) {
  const body = PasswordWithCodeSchema.parse({
    ...input,
    contact: normalizeContact(input.contact),
  });
  return api('/auth/reset', OkResultSchema, { body, post: true, signal });
}

export async function submitPasswordChange(
  input: { contact: string; code: string; password: string; confirmPassword: string },
  signal?: AbortSignal,
) {
  const body = PasswordWithCodeSchema.parse({
    ...input,
    contact: normalizeContact(input.contact),
  });
  return api('/auth/password', OkResultSchema, { body, post: true, signal });
}

export async function submitAddBackupContact(
  input: { contact: string; code: string },
  signal?: AbortSignal,
) {
  const body = AddBackupContactSchema.parse({
    contact: normalizeContact(input.contact),
    code: input.code,
  });
  return api('/auth/contacts', OkResultSchema, { body, post: true, signal });
}

export async function submitReplaceContact(
  input: { contact: string; code: string; oldContact: string; oldCode: string },
  signal?: AbortSignal,
) {
  const body = ReplaceContactSchema.parse({
    contact: normalizeContact(input.contact),
    code: input.code,
    oldContact: normalizeContact(input.oldContact),
    oldCode: input.oldCode,
  });
  return api('/auth/contacts', OkResultSchema, { body, post: true, signal });
}

export async function fetchAuthSecurity(signal?: AbortSignal): Promise<AuthSecurityView> {
  return api('/auth/security', AuthSecurityViewSchema, { signal });
}

export async function fetchStudentIdentity(
  signal?: AbortSignal,
): Promise<{ identity: StudentIdentityView | null; unsupported: boolean }> {
  try {
    const identity = await api('/student/identity', StudentIdentityViewSchema, { signal });
    return { identity, unsupported: false };
  } catch (error) {
    if (
      error instanceof RequestError &&
      (error.status === 404 || error.status === 405 || error.status === 501)
    ) {
      return { identity: null, unsupported: true };
    }
    throw error;
  }
}

export async function submitStudentIdentity(
  input: { studentNumber: string; name: string },
  signal?: AbortSignal,
): Promise<StudentIdentityView> {
  const body = SubmitStudentIdentitySchema.parse(input);
  return api('/student/identity', StudentIdentityViewSchema, { body, post: true, signal });
}
