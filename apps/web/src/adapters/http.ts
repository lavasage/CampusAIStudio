import { ApiErrorSchema, COPY } from '@campus-ai/shared';

export class RequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    const errors: Record<string, string> = COPY.errors.api;
    super(
      errors[code] ?? (status === 403 ? COPY.errors.api.FORBIDDEN : COPY.errors.api.REQUEST_FAILED),
    );
  }
}
export type Decoder<T> = { parse: (data: unknown) => T };
export const segment = encodeURIComponent;
export async function api<T>(
  path: string,
  schema: Decoder<T>,
  options: {
    body?: unknown;
    key?: string;
    expectedUser?: string;
    post?: boolean;
    status?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const write = options.post || options.body !== undefined;
  const response = await fetch('/api/v1' + path, {
    method: write ? 'POST' : 'GET',
    credentials: 'include',
    redirect: 'error',
    cache: 'no-store',
    signal: options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)])
      : AbortSignal.timeout(15000),
    headers: {
      ...(options.expectedUser && { 'X-Expected-User': segment(options.expectedUser) }),
      ...(write && { 'Idempotency-Key': options.key ?? crypto.randomUUID() }),
      ...(options.body !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  }).catch(() => {
    throw new RequestError(0, 'NETWORK');
  });
  if (!response.ok) {
    const error = ApiErrorSchema.safeParse(await response.json().catch(() => null));
    const fallbackCode =
      response.status === 404 || response.status === 405 || response.status === 501
        ? 'ENDPOINT_NOT_READY'
        : 'REQUEST_FAILED';
    throw new RequestError(response.status, error.data?.code ?? fallbackCode);
  }
  if (response.status !== (options.status ?? 200))
    throw new RequestError(response.status, 'INVALID_RESPONSE');
  try {
    return schema.parse(await response.json());
  } catch {
    throw new RequestError(response.status, 'INVALID_RESPONSE');
  }
}
export const errorText = (e: unknown) =>
  e instanceof RequestError ? e.message : COPY.errors.api.INVALID_REQUEST;
