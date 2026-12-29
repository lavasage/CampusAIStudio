import {
  COPY,
  ApiErrorSchema,
  LoginRequestSchema,
  LoginResponseSchema,
  type LoginRequest,
  type SessionUser,
} from '@campus-ai/shared';

type LoginResult =
  | { status: 'invalid'; errors: Partial<Record<keyof LoginRequest, string[]>> }
  | { status: 'error'; message: string }
  | { status: 'authenticated'; user: SessionUser };

export type LoginState = LoginResult | { status: 'idle' | 'submitting' };

const loginFields = LoginRequestSchema.keyof();

export function validateLogin(values: LoginRequest, fieldCopy = COPY.login.fields) {
  const result = LoginRequestSchema.safeParse(values);
  if (result.success) return { status: 'valid' as const, data: result.data };

  const { fieldErrors } = result.error.flatten((issue) => {
    const field = loginFields.safeParse(issue.path[0]);
    return field.success && issue.code === 'too_small' && issue.minimum === 1
      ? fieldCopy[field.data].required
      : COPY.errors.login.invalidRequest;
  });
  return { status: 'invalid' as const, errors: fieldErrors };
}

function messageForStatus(status: number) {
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

export async function submitLogin(
  values: LoginRequest,
  onSubmitting: () => void,
  fieldCopy = COPY.login.fields,
): Promise<LoginResult> {
  const request = validateLogin(values, fieldCopy);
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
            : messageForStatus(response.status),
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
