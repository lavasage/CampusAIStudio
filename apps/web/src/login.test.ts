import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COPY,
  LoginRequestSchema,
  LoginResponseSchema,
  RoleSchema,
  SessionUserSchema,
} from '@campus-ai/shared';
import { submitLogin } from './login.js';

const credentials = { account: 'S2401', password: ' demo password ' };
const user = {
  userId: 'user-24',
  tenantId: 'tenant-bfa',
  tenantName: 'Pilot Academy',
  account: 'S2401',
  displayName: 'Lin He',
  role: 'STUDENT',
};

describe('shared authentication contracts', () => {
  it('normalizes identifiers, preserves the exact password and rejects client-supplied roles', () => {
    expect(LoginRequestSchema.parse({ ...credentials, account: ' S2401 ' })).toEqual(credentials);
    expect(LoginRequestSchema.safeParse({ ...credentials, role: 'SCHOOL_ADMIN' }).success).toBe(
      false,
    );
  });

  it.each([
    { tenantCode: 'BFA' },
    { tenantId: 'other' },
    { tenantCode: '  ' },
    { account: '\t' },
    { password: '' },
    { password: 1234 },
  ])('rejects incomplete or mistyped credentials %o', (change) => {
    expect(LoginRequestSchema.safeParse({ ...credentials, ...change }).success).toBe(false);
  });

  it.each(RoleSchema.options)(
    'accepts a server session for %s and projects only public fields',
    (role) => {
      const session = { ...user, role };
      expect(LoginResponseSchema.parse({ user: { ...session, passwordHash: 'private' } })).toEqual({
        user: session,
      });
    },
  );

  it.each(Object.keys(user))('requires the session field %s', (field) => {
    expect(SessionUserSchema.safeParse({ ...user, [field]: undefined }).success).toBe(false);
  });

  it('rejects an unknown role, blank identity and a success flag without a user', () => {
    expect(SessionUserSchema.safeParse({ ...user, role: 'OWNER' }).success).toBe(false);
    expect(SessionUserSchema.safeParse({ ...user, tenantId: '  ' }).success).toBe(false);
    expect(LoginResponseSchema.safeParse({ success: true }).success).toBe(false);
  });
});

describe('login form submission', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports all invalid fields without starting a request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const pending = vi.fn();
    const result = await submitLogin({ account: '', password: '' }, pending);
    expect(result).toEqual({
      status: 'invalid',
      errors: {
        account: [COPY.login.fields.account.required],
        password: [COPY.login.fields.password.required],
      },
    });
    expect(pending).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('enters the pending state before POST and accepts only the returned session', async () => {
    const pending = vi.fn();
    let reply!: (response: Response) => void;
    const fetch = vi.fn(() => {
      expect(pending).toHaveBeenCalledOnce();
      return new Promise<Response>((resolve) => {
        reply = resolve;
      });
    });
    vi.stubGlobal('fetch', fetch);
    const submission = submitLogin({ ...credentials, account: ' S2401 ' }, pending);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1/auth/login',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          'Idempotency-Key': expect.any(String),
        }),
        credentials: 'include',
        body: JSON.stringify(credentials),
      }),
    );
    reply(Response.json({ user }));
    await expect(submission).resolves.toEqual({ status: 'authenticated', user });
  });

  it.each([
    [400, COPY.errors.login.invalidRequest],
    [401, COPY.errors.login.invalidCredentials],
    [403, COPY.errors.login.accountDisabled],
    [404, COPY.errors.login.endpointUnavailable],
    [405, COPY.errors.login.endpointUnavailable],
    [422, COPY.errors.login.invalidRequest],
    [429, COPY.errors.login.rateLimited],
    [501, COPY.errors.login.endpointUnavailable],
    [503, COPY.errors.login.serviceUnavailable],
  ] as const)('translates HTTP %i without rendering the response body', async (status, message) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('internal detail', { status })));
    const result = await submitLogin(credentials, vi.fn());
    expect(result).toEqual({ status: 'error', message });
  });

  it.each([Response.json({ user: { ...user, role: 'OWNER' } }), new Response('<html></html>')])(
    'rejects an invalid successful response',
    async (response) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
      const result = await submitLogin(credentials, vi.fn());
      expect(result).toEqual({ status: 'error', message: COPY.errors.login.invalidResponse });
    },
  );

  it('reports a request timeout', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('', 'TimeoutError')));
    await expect(submitLogin(credentials, vi.fn())).resolves.toEqual({
      status: 'error',
      message: COPY.errors.login.timeout,
    });
  });

  it('reports a connection failure and allows a subsequent attempt', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(Response.json({ user }));
    vi.stubGlobal('fetch', fetch);
    await expect(submitLogin(credentials, vi.fn())).resolves.toEqual({
      status: 'error',
      message: COPY.errors.login.network,
    });
    await expect(submitLogin(credentials, vi.fn())).resolves.toEqual({
      status: 'authenticated',
      user,
    });
  });
});

it('keeps role selection inside the sign-in panel without an empty reel', async () => {
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { LoginPage } = await import('./pages/LoginPage.js');
  const html = renderToStaticMarkup(createElement(LoginPage, { onAuthenticated: vi.fn() }));
  expect(html.indexOf('role-grid')).toBeGreaterThan(html.indexOf('id="role-login"'));
  expect(html.match(/class="role-tile"/g)).toHaveLength(4);
  expect(html).not.toMatch(/role-emblem|class="reel"/);
});
