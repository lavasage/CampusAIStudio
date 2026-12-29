import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COPY,
  IdResultSchema,
  RoleSchema,
  RunAcceptedSchema,
  type SessionUser,
} from '@campus-ai/shared';
import { createViews } from 'virtual:campus-prototype';
import { compilePrototype } from '../../prototype-plugin.js';
import { LoginPage } from '../pages/LoginPage.js';
import { OpsLogin } from '../pages/OpsPortal.js';
import { portalRoute } from '../routing.js';
import { api, RequestError } from './http.js';
import { createDraft, generationIntent, IntentKeys, quote, assetUrl } from './campus-data.js';

const user: SessionUser = {
  tenantId: 't',
  tenantName: 'School',
  userId: 'u',
  account: 's1',
  displayName: 'A',
  role: 'STUDENT',
};
it('renders exactly four campus choices and an independent operations credential form', () => {
  const campus = renderToStaticMarkup(<LoginPage onAuthenticated={vi.fn()} />);
  for (const role of RoleSchema.options.filter((r) => r !== 'PLATFORM_OPS'))
    expect(campus).toContain('id="name-' + role + '"');
  expect(campus).not.toContain(COPY.roles.PLATFORM_OPS);
  expect(campus).not.toContain('/ops');
  const ops = renderToStaticMarkup(<OpsLogin onAuthenticated={vi.fn()} />);
  expect(ops.match(/<input /g)).toHaveLength(2);
  expect(ops).toContain(COPY.ops.login);
  expect(ops).not.toContain(COPY.login.chooseRole);
});
it.each([null, ...RoleSchema.options])('guards direct links, reload and root for %s', (role) => {
  const session = role ? { ...user, role } : null,
    ops = role === 'PLATFORM_OPS';
  expect(portalRoute('/ops', session)).toEqual(ops ? { page: 'ops' } : { redirect: '/ops/login' });
  expect(portalRoute('/ops/login', session)).toEqual(
    ops ? { redirect: '/ops' } : { page: 'ops-login' },
  );
  expect(portalRoute('/', session)).toEqual(
    ops ? { redirect: '/ops' } : { page: role ? 'campus' : 'login' },
  );
});
it('compiles only indexed prototype presentation, excluding all simulated sources and entry points', () => {
  const html = readFileSync(new URL('../../prototype.html', import.meta.url), 'utf8');
  const compiled = compilePrototype(html, COPY.prototype);
  expect(compiled.shell).toContain('id="main"');
  expect(compiled.module).toContain('class="review-matrix"');
  const views = createViews({
    ui: createDraft(),
    fmt: String,
    esc: String,
    demoSpace: () => false,
    spaceOf: () => ({ assignments: [] }),
  });
  const pipeline = views.pipeline('course', [13, 26, 248]);
  expect(pipeline).toContain('class="canvas-board"');
  expect(pipeline.match(/data-a="pickNode"/g)).toHaveLength(5);
  expect(compiled.shell + compiled.module).not.toMatch(
    /localStorage|seedComicShowcase|data-a="identity"|data:image\/|function newTask|tickQueue|<script>/,
  );
  for (const brand of [
    ['logo', 'icon'],
    ['\u5149\u8f89', '\u57ce\u5e02'],
  ])
    expect((compiled.module + compiled.css + compiled.shell).toLowerCase()).not.toContain(
      brand.join(''),
    );
  const labels = { ...COPY.prototype };
  const first = Object.keys(labels)[0]!;
  Reflect.deleteProperty(labels, first);
  expect(() => compilePrototype(html, labels)).toThrow(/Missing prototype copy/);
});
it('keeps native review actions tied to DTO state when a display label changes', () => {
  const views = createViews({
    canWrite: () => true,
    lookupT: () => undefined,
    spaceTitle: String,
    nameOf: String,
    fmt: String,
    esc: String,
  });
  const work = {
    id: 'w',
    space: 's',
    student: 'u',
    title: 'Example',
    assets: [],
    status: 'Edited label',
    statusCode: 'PENDING',
  };
  expect(views.workTable([work])).toContain('class="btn small"');
  expect(views.workTable([{ ...work, statusCode: 'REVIEWED', score: 93 }])).toContain('93');
  expect(views.workTable([{ ...work, statusCode: 'REVIEWED', score: 93 }])).not.toContain(
    'class="btn small"',
  );
});
describe('wire DTOs and failure recovery', () => {
  afterEach(() => vi.unstubAllGlobals());
  const assignment = {
    id: 'a',
    title: 'A',
    isOpen: true,
    isClassroomMode: true,
    billingUnit: 'PER_STEP' as const,
    allowedModelIds: ['seedream-5.5', 'seedance-2.0-mini', 'none'],
  };
  it('quotes the exact admitted quantities and includes the five studio controls in the intent', () => {
    const draft = {
      ...createDraft(assignment),
      draft: 'Scene',
      shots: ['Cut'],
      styleRef: 'Blue',
      narration: 'Voice',
      camera: 'Pan',
      ratio: '9:16',
      soundtrack: 'Jazz',
    };
    const intent = generationIntent('s', assignment, draft);
    expect(intent.steps).toEqual([
      { modelId: 'seedream-5.5', quantity: 1 },
      { modelId: 'seedream-5.5', quantity: 2 },
      { modelId: 'seedance-2.0-mini', quantity: 1 },
    ]);
    for (const input of ['Scene', 'Cut', 'Blue', 'Voice', 'Pan', '9:16', 'Jazz'])
      expect(intent.prompt).toContain(input);
    expect(quote(draft, assignment).points).toBe(287);
    expect(() => quote({ ...draft, imgModel: 'other' }, assignment)).toThrow();
    expect(
      quote(createDraft({ ...assignment, allowedModelIds: ['seedream-5.5'] }), assignment).points,
    ).toBe(39);
  });
  it('binds retry keys to unchanged intents, requires a 202 receipt, maps errors and uses the protected content URL', async () => {
    const keys = new IntentKeys(),
      path = '/workflows/runs',
      body = generationIntent('s', assignment, { ...createDraft(assignment), draft: 'Scene' });
    const key = keys.key(path, body);
    expect(keys.key(path, { ...body })).toBe(key);
    expect(keys.key(path, { ...body, prompt: 'Other' })).not.toBe(key);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: 'SEMESTER_CIRCUIT_OPEN' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ id: 'unexpected' }))
      .mockResolvedValueOnce(
        Response.json(
          { runId: 'r', frozenPoints: 287, availablePoints: '9007199254740999' },
          { status: 202 },
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const post = () => api(path, RunAcceptedSchema, { body, key, status: 202 });
    await expect(post()).rejects.toThrow(COPY.errors.api.SEMESTER_CIRCUIT_OPEN);
    await expect(post()).rejects.toThrow(COPY.errors.api.INVALID_RESPONSE);
    await expect(post()).resolves.toMatchObject({ availablePoints: '9007199254740999' });
    expect(fetch).toHaveBeenCalledWith(
      '/api/v1' + path,
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ 'Idempotency-Key': key }),
      }),
    );
    keys.confirmed(path, body);
    expect(keys.key(path, body)).not.toBe(key);
    expect(assetUrl('a/b', true)).toBe('/api/v1/assets/a%2Fb/content?preview=1');
  });
  it('rejects malformed DTOs and expired sessions', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ok: true }))
        .mockResolvedValueOnce(Response.json({ code: 'SESSION_REQUIRED' }, { status: 401 })),
    );
    await expect(api('/x', IdResultSchema)).rejects.toBeInstanceOf(RequestError);
    await expect(api('/x', IdResultSchema)).rejects.toMatchObject({
      status: 401,
      code: 'SESSION_REQUIRED',
    });
  });
});
