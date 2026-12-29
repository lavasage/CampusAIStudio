import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

describe('campus-ai-api bootstrap & OpenAPI contract', () => {
  it('returns validated health response with 1 RMB = 100 points baseline', async () => {
    const app = await buildApp({ storageProvider: 'local', aiGatewayProvider: 'mock' });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(body.pointsPerRmb).toBe(100);
    expect(body.storageProvider).toBe('local');
    expect(body.aiGatewayProvider).toBe('mock');
    await app.close();
  });

  it('exposes OpenAPI 3.1 schema document', async () => {
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/api/v1/meta']).toBeDefined();
    const login = spec.paths['/api/v1/auth/login'].post;
    expect(login.requestBody.content['application/json'].schema.required.sort()).toEqual([
      'account',
      'password',
      'tenantCode',
    ]);
    expect(Object.keys(login.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403']),
    );
    expect(spec.components.securitySchemes.cookieSession).toMatchObject({
      in: 'cookie',
      name: 'campus_session',
    });
    expect(spec.paths['/api/v1/auth/me'].get.security).toEqual([{ cookieSession: [] }]);
    expect(login.responses['200'].headers).toHaveProperty('Set-Cookie');
    expect(spec.paths['/api/v1/auth/me'].get.responses['401'].headers).toHaveProperty('x-trace-id');
    const logout = spec.paths['/api/v1/auth/logout'].post.responses['204'];
    expect(logout.headers).toHaveProperty('Set-Cookie');
    expect(logout).not.toHaveProperty('content');
    const file = spec.paths['/api/v1/assets/{assetId}/content'].get.responses;
    expect(file['200'].content['application/octet-stream'].schema.format).toBe('binary');
    expect(file['403'].content).toHaveProperty('application/json');
    await app.close();
  });
});
