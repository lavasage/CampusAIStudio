import { LoginResponseSchema, type SessionUser } from '@campus-ai/shared';

export type SessionState =
  { phase: 'checking' | 'guest' | 'unavailable' } | { phase: 'authenticated'; user: SessionUser };

export async function restoreSession(signal: AbortSignal): Promise<SessionState> {
  try {
    const response = await fetch('/api/v1/auth/me', {
      credentials: 'include',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 401 || response.status === 403) return { phase: 'guest' };
    if (response.ok) {
      const result = LoginResponseSchema.safeParse(await response.json());
      if (result.success) return { phase: 'authenticated', user: result.data.user };
    }
  } catch {
    // The caller can retry without discarding the server's session.
    return { phase: 'unavailable' };
  }
  return { phase: 'unavailable' };
}

export async function endSession() {
  try {
    const response = await fetch('/api/v1/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    return response.status === 204 || response.status === 401;
  } catch {
    return false;
  }
}
