import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createMongoAbility } from '@casl/ability';
import type { TaskStatus } from '@prisma/client';
import { LoginResponseSchema } from '@campus-ai/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { nativePolicy, rules, type PolicyFactory } from '../src/modules/auth-edu/ability.js';
import { hashPassword, verifyPassword } from '../src/modules/auth-edu/password.js';
import { createTestDatabase } from './database.js';
import { school } from './fixtures.js';

// Only this test harness imports CASL. Both engines serve the same HTTP routes and PG queries.
const caslPolicy: PolicyFactory = (role) => createMongoAbility(rules[role]);
const password = 'fixture-password';
const port = Number(process.env.CAIS_AUTH_TEST_PORT ?? process.env.CAIS_TEST_API_PORT ?? 48152);
const origin = 'http://127.0.0.1:' + port;
let database: Awaited<ReturnType<typeof createTestDatabase>>;
let directory: string;
let storage: LocalStorageAdapter;
let fixtureHash: string;

beforeAll(async () => {
  database = await createTestDatabase();
  const parent = join(process.cwd(), 'node_modules', '.cache');
  await mkdir(parent, { recursive: true });
  directory = await mkdtemp(join(parent, 'wp2-assets-'));
  storage = new LocalStorageAdapter({ root: directory, baseUrl: origin });
  fixtureHash = await hashPassword(password);
}, 120_000);

afterAll(async () => {
  try {
    if (database) await database.dispose();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

function http(
  path: string,
  cookie = '',
  body?: object,
  method = body ? 'POST' : 'GET',
  trace = '',
  headers: Record<string, string> = {},
) {
  if (cookie) headers.cookie = cookie;
  if (body) headers['content-type'] = 'application/json';
  if (trace) headers['x-trace-id'] = trace;
  return fetch(origin + '/api/v1' + path, {
    method,
    headers,
    body: body && JSON.stringify(body),
    redirect: 'manual',
  });
}
async function json(response: Promise<Response>, status = 200) {
  const result = await response;
  const text = await result.text();
  expect(result.status, text).toBe(status);
  return JSON.parse(text);
}
async function signIn(tenantCode: string, account: string, secret = password, trace?: string) {
  const response = await http(
    /^(OPS01|ops|otherOps)$/.test(account) ? '/ops/auth/login' : '/auth/login',
    '',
    { tenantCode, account, password: secret },
    'POST',
    trace,
  );
  expect(response.status, 'login ' + account).toBe(200);
  const header = response.headers.get('set-cookie')!;
  expect(header).toMatch(/; HttpOnly; SameSite=Lax/);
  expect(response.headers.get('x-trace-id')).toBeTruthy();
  const body = await response.json();
  const { user } = LoginResponseSchema.parse(body);
  expect(body).toEqual({ user });
  return { cookie: header.split(';')[0]!, user };
}
const forbidden = (request: Promise<Response>) =>
  expect(json(request, 403)).resolves.toEqual({ code: 'FORBIDDEN' });

it('returns 404 for the former local download route on the default app', async () => {
  const app = await buildApp();
  try {
    const url = '/api/v1/storage/local';
    expect(app.hasRoute({ method: 'GET', url })).toBe(false);
    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

describe('PostgreSQL seed, authentication, audit and schema guards', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  beforeAll(async () => {
    database.seed();
    app = await buildApp({ db: database.db, storageAdapter: storage });
    await app.listen({ port, host: '127.0.0.1' });
  }, 120_000);
  afterAll(async () => {
    await app?.close();
  });

  it('preserves and replays the migrated task with zero credit, restored credit and full cross-space slots', async () => {
    const { db } = database;
    expect(await db.generationTask.findUniqueOrThrow({ where: { id: 'original' } })).toMatchObject({
      tenantId: 'legacy',
      status: 'QUEUED',
      frozenPoints: 13,
    });
    expect(await db.space.findUniqueOrThrow({ where: { id: 'class' } })).toMatchObject({
      budgetPoints: 40n,
      frozenPoints: 13n,
      ownerId: null,
    });
    expect(
      await db.spaceBalance.findUniqueOrThrow({
        where: { tenantId_spaceId: { tenantId: 'legacy', spaceId: 'class' } },
      }),
    ).toMatchObject({ unallocatedPoints: 27n });
    expect(await db.walletLedgerEntry.findMany({ where: { tenantId: 'legacy' } })).toEqual([
      expect.objectContaining({ deltaPoints: 13, taskId: 'original', reversalOfEntryId: null }),
    ]);
    expect(
      await db.transactionalOutbox.findUniqueOrThrow({ where: { id: 'old-event' } }),
    ).toMatchObject({
      status: 'PENDING',
      payloadJson: { taskId: 'original' },
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });

    const tenantId = 'legacy';
    const spaceId = 'class';
    const userId = 'prior-student';
    const key = { tenantId, spaceId, userId };
    await db.user.create({
      data: {
        id: userId,
        tenantId,
        account: 'S1000',
        displayName: 'Student',
        role: 'STUDENT',
        passwordHash: fixtureHash,
      },
    });
    const assignment = {
      tenantId,
      title: 'Courtyard',
      allowedModelIds: ['seedream-5.5'],
      billingUnit: 'PER_STEP' as const,
    };
    const courseWork = await db.assignment.create({ data: { ...assignment, spaceId } });
    const { cookie } = await signIn('LEGACY', 'S1000');
    const submit = (work: typeof courseWork, requestKey: string) =>
      http(
        '/workflows/runs',
        cookie,
        {
          spaceId: work.spaceId,
          assignmentId: work.id,
          prompt: 'Courtyard',
          steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
        },
        'POST',
        '',
        { 'idempotency-key': requestKey },
      );
    await forbidden(submit(courseWork, 'request'));
    await db.spaceMember.create({ data: { ...key, taskFrozenPoints: 13 } });
    await db.memberWallet.create({ data: key });
    const terminal: TaskStatus[] = ['SUCCEEDED', 'PARTIAL_SUCCEEDED', 'FAILED', 'CANCELLED'];
    const inFlight = { tenantId, studentId: userId, status: { notIn: terminal } };
    const snapshot = async () => ({
      runs: await db.workflowRun.count({ where: { tenantId } }),
      nodes: await db.nodeRun.count({ where: { tenantId } }),
      occupied:
        (await db.generationTask.count({ where: inFlight })) +
        (await db.workflowRun.count({ where: inFlight })),
      slots: await db.userConcurrencyLock.findUnique({
        where: { tenantId_userId: { tenantId, userId } },
        select: { inFlight: true },
      }),
      freezes: await db.walletLedgerEntry.count({
        where: { tenantId, eventType: { in: ['FREEZE', 'FROZEN'] } },
      }),
      outbox: await db.transactionalOutbox.count({ where: { tenantId } }),
      space: await db.space.findUniqueOrThrow({
        where: { id: spaceId },
        select: { frozenPoints: true },
      }),
      member: await db.spaceMember.findUniqueOrThrow({
        where: { tenantId_spaceId_userId: key },
        select: { taskFrozenPoints: true, wallet: { select: { availablePoints: true } } },
      }),
    });
    const replay = async (available: bigint, otherRuns: number) => {
      const before = await snapshot();
      expect(before).toEqual({
        runs: otherRuns,
        nodes: otherRuns,
        occupied: 1 + otherRuns,
        slots: otherRuns ? { inFlight: 2 } : null,
        freezes: 1 + otherRuns,
        outbox: 1 + otherRuns,
        space: { frozenPoints: 13n },
        member: { taskFrozenPoints: 13n, wallet: { availablePoints: available } },
      });
      expect(await json(submit(courseWork, 'request'), 202)).toEqual({
        runId: 'original',
        frozenPoints: 13,
        availablePoints: String(available),
      });
      expect(await snapshot()).toEqual(before);
    };

    expect((await json(submit(courseWork, 'unfunded'), 409)).code).toBe(
      'INSUFFICIENT_MEMBER_FUNDS',
    );
    await replay(0n, 0);
    await db.$transaction([
      db.spaceBalance.update({
        where: { tenantId_spaceId: { tenantId, spaceId } },
        data: { unallocatedPoints: { decrement: 13 } },
      }),
      db.memberWallet.update({
        where: { tenantId_spaceId_userId: key },
        data: { availablePoints: { increment: 13 } },
      }),
    ]);
    await replay(13n, 0);

    const projectWork = await db.$transaction(async (tx) => {
      await tx.semesterBudget.update({
        where: { id: 'term' },
        data: { regularAvailPoints: { decrement: 13 } },
      });
      const project = await tx.space.create({
        data: { tenantId, semesterId: 'term', type: 'PROJECT', name: 'Studio', budgetPoints: 13 },
      });
      const member = { tenantId, spaceId: project.id, userId };
      await tx.spaceMember.create({ data: member });
      await tx.memberWallet.create({ data: { ...member, personalLimitPoints: 13 } });
      return tx.assignment.create({ data: { ...assignment, spaceId: project.id } });
    });
    expect((await json(submit(projectWork, 'request'), 202)).runId).not.toBe('original');
    expect((await json(submit(courseWork, 'third'), 409)).code).toBe('CONCURRENCY_LIMIT');
    await replay(13n, 1);
  });

  it('materializes the nine node states, integer point columns and both accounting guards in this PostgreSQL schema', async () => {
    const db = database.db;
    const [states] = await db.$queryRaw<
      { values: string[] }[]
    >`SELECT enum_range(NULL::"NodeStatus")::text[] AS values`;
    expect(states?.values).toEqual([
      'QUEUED',
      'RUNNING',
      'RETRY_WAIT',
      'TRANSFERRING',
      'DELIVERED_PENDING_FINAL',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED',
      'UNKNOWN_TIMEOUT',
    ]);
    const fields = await db.$queryRaw<
      { table_name: string; column_name: string; data_type: string }[]
    >`
      SELECT table_name, column_name, data_type FROM information_schema.columns
      WHERE table_schema = current_schema() AND (column_name LIKE '%Points' OR column_name IN ('points','accountingFinalized'))`;
    expect(
      fields
        .filter((f) => f.column_name === 'accountingFinalized')
        .map((f) => [f.table_name, f.data_type])
        .sort(),
    ).toEqual([
      ['NodeRun', 'boolean'],
      ['WorkflowRun', 'boolean'],
    ]);
    const monetary = fields.filter((f) => f.column_name !== 'accountingFinalized');
    expect(monetary.length).toBeGreaterThanOrEqual(24);
    expect(monetary.filter((f) => !['integer', 'bigint'].includes(f.data_type))).toEqual([]);
  });

  it('seeds exactly five accounts twice with stable identities, independent salts and usable credentials', async () => {
    const db = database.db;
    const tenant = await db.tenant.findUniqueOrThrow({ where: { code: 'BFA' } });
    const all = () =>
      db.user.findMany({ where: { tenantId: tenant.id }, orderBy: { account: 'asc' } });
    const before = await all();
    database.seed();
    expect(await all()).toEqual(before);
    expect(before.map((u) => u.account)).toEqual(['ADM01', 'OPS01', 'S2401', 'T001', 'TA01']);
    expect(new Set(before.map((u) => u.passwordHash.split('$')[4])).size).toBe(5);
    const roles = [];
    for (const u of before) {
      expect(u.passwordHash).toMatch(/^scrypt\$/);
      expect(await verifyPassword('CampusDemo2026', u.passwordHash)).toBe(true);
      const { user, cookie } = await signIn('BFA', u.account, 'CampusDemo2026');
      roles.push(user.role);
      expect(user).toEqual({
        tenantId: tenant.id,
        tenantName: tenant.name,
        userId: u.id,
        role: u.role,
        account: u.account,
        displayName: u.displayName,
      });
      expect(await json(http('/auth/me', cookie))).toEqual({ user });
    }
    expect(new Set(roles).size).toBe(5);
  }, 120_000);

  it('binds a reversal to its tenant and original ledger row and refuses duplicate operations and history edits', async () => {
    const db = database.db;
    const { id: tenantId } = await db.tenant.findUniqueOrThrow({ where: { code: 'BFA' } });
    const entry = await db.walletLedgerEntry.create({
      data: {
        tenantId,
        actorId: 'fixture',
        eventType: 'SETTLED',
        deltaPoints: 13,
        reason: 'delivered',
        traceId: 'ledger-proof',
      },
    });
    const data = {
      tenantId,
      operationKey: 'reversal-1',
      originalEntryId: entry.id,
      points: 13,
      traceId: 'ledger-proof',
    };
    await db.ledgerReversal.create({ data });
    await expect(db.ledgerReversal.create({ data })).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      db.ledgerReversal.create({ data: { ...data, tenantId: 'another-tenant' } }),
    ).rejects.toMatchObject({ code: 'P2003' });
    const correction = await db.walletLedgerEntry.create({
      data: {
        tenantId,
        actorId: 'fixture',
        eventType: 'REVERSED',
        reversalOfEntryId: entry.id,
        deltaPoints: -13,
        reason: 'approved',
        traceId: 'ledger-proof',
      },
    });
    expect(correction.reversalOfEntryId).toBe(entry.id);
    await expect(
      db.walletLedgerEntry.update({ where: { id: entry.id }, data: { deltaPoints: 0 } }),
    ).rejects.toThrow(/append-only/);
    expect(await db.ledgerReversal.count({ where: { tenantId, originalEntryId: entry.id } })).toBe(
      1,
    );
  });

  it.each(['OPS01', 'S2401', 'T001', 'TA01', 'ADM01'])(
    'rejects verified %s on the wrong login channel without issuing a session',
    async (account) => {
      const db = database.db,
        ops = account === 'OPS01',
        channel = ops ? 'campus' : 'ops',
        trace = 'wrong-channel-' + account;
      const tenant = await db.tenant.findUniqueOrThrow({ where: { code: 'BFA' } });
      const user = await db.user.findUniqueOrThrow({
        where: { tenantId_account: { tenantId: tenant.id, account } },
      });
      const count = () => db.session.count({ where: { userId: user.id } });
      const before = await count();
      const res = await http(
        ops ? '/auth/login' : '/ops/auth/login',
        '',
        { tenantCode: 'BFA', account, password: 'CampusDemo2026' },
        'POST',
        trace,
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await res.json()).toEqual({
        code: ops ? 'OPS_CHANNEL_REQUIRED' : 'CAMPUS_CHANNEL_REQUIRED',
      });
      expect(await count()).toBe(before);
      expect(
        await db.auditLog.count({
          where: {
            action: 'AUTH_CHANNEL_DENIED',
            tenantId: tenant.id,
            actorId: user.id,
            traceId: trace,
            resourceId: channel,
          },
        }),
      ).toBe(1);
    },
  );

  it('returns 401 for invalid credentials, 403 for a verified disabled account and validates the login DTO', async () => {
    const db = database.db;
    const tenant = await db.tenant.findUniqueOrThrow({ where: { code: 'BFA' } });
    await db.user.create({
      data: {
        tenantId: tenant.id,
        account: 'disabled',
        role: 'TA',
        status: 'DISABLED',
        displayName: 'Disabled',
        passwordHash: fixtureHash,
      },
    });
    for (const [tenantCode, account, secret] of [
      ['BFA', 'S2401', 'incorrect'],
      ['BFA', 'absent', password],
      ['absent', 'S2401', password],
    ]) {
      expect(
        await json(http('/auth/login', '', { tenantCode, account, password: secret }), 401),
      ).toEqual({ code: 'INVALID_CREDENTIALS' });
    }
    expect(
      await json(
        http('/auth/login', '', { tenantCode: 'BFA', account: 'disabled', password }),
        403,
      ),
    ).toEqual({ code: 'ACCOUNT_DISABLED' });
    expect(
      await json(
        http('/auth/login', '', {
          tenantCode: 'BFA',
          account: 'S2401',
          password,
          role: 'SCHOOL_ADMIN',
        }),
        400,
      ),
    ).toEqual({ code: 'INVALID_REQUEST' });
    expect(
      await db.session.count({ where: { tenantId: tenant.id, user: { account: 'disabled' } } }),
    ).toBe(0);
    expect(
      await db.auditLog.count({ where: { tenantId: tenant.id, action: 'AUTH_LOGIN_DISABLED' } }),
    ).toBe(1);
    expect(
      await db.auditLog.count({ where: { tenantId: null, action: 'AUTH_LOGIN_INVALID' } }),
    ).toBe(1);
  });

  it('restores only a live cookie, revokes it once under simultaneous logouts and appends traced audit records', async () => {
    const db = database.db;
    const { cookie, user } = await signIn('BFA', 'S2401', 'CampusDemo2026', 'wp2-login');
    const token = cookie.slice(cookie.indexOf('=') + 1);
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const session = await db.session.findFirstOrThrow({
      where: { tenantId: user.tenantId, tokenHash },
    });
    expect(session.revokedAt).toBeNull();
    expect(session.tokenHash).not.toBe(token);
    const me = await http('/auth/me', cookie, undefined, 'GET', 'wp2-restore');
    expect(me.headers.get('x-trace-id')).toBe('wp2-restore');
    expect(await me.json()).toEqual({ user });
    const responses = await Promise.all(
      [1, 2].map(() => http('/auth/logout', cookie, undefined, 'POST', 'wp2-logout')),
    );
    for (const response of responses) {
      expect(response.status).toBe(204);
      expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
      expect(await response.text()).toBe('');
    }
    expect(await json(http('/auth/me', cookie), 401)).toEqual({ code: 'SESSION_REQUIRED' });
    const history = await db.auditLog.findMany({
      where: { tenantId: user.tenantId, resourceId: session.id },
      orderBy: { id: 'asc' },
    });
    expect(history.map((e) => [e.action, e.traceId, e.actorId])).toEqual([
      ['AUTH_LOGIN', 'wp2-login', user.userId],
      ['AUTH_LOGOUT', 'wp2-logout', user.userId],
    ]);
    expect(await db.session.findUniqueOrThrow({ where: { id: session.id } })).toMatchObject({
      revokedAt: expect.any(Date),
    });
    await expect(
      db.auditLog.update({ where: { id: history[0]!.id }, data: { action: 'changed' } }),
    ).rejects.toThrow(/append-only/);
    await expect(db.auditLog.delete({ where: { id: history[0]!.id } })).rejects.toThrow(
      /append-only/,
    );
    expect(await db.auditLog.count({ where: { resourceId: session.id } })).toBe(2);
  });

  it('rechecks live account status and the database expiry on every request', async () => {
    const db = database.db;
    const { cookie, user } = await signIn('BFA', 'T001', 'CampusDemo2026');
    const where = { id: user.userId, tenantId: user.tenantId };
    await db.user.update({ where, data: { status: 'DISABLED' } });
    expect(await json(http('/auth/me', cookie), 403)).toEqual({ code: 'ACCOUNT_DISABLED' });
    await db.user.update({ where, data: { status: 'ACTIVE' } });
    expect(await json(http('/auth/me', cookie))).toEqual({ user });
    await db.session.updateMany({
      where: { tenantId: user.tenantId, userId: user.userId },
      data: { expiresAt: new Date(0) },
    });
    for (const value of [cookie, '', 'campus_session=invalid'])
      expect(await json(http('/auth/me', value), 401)).toEqual({ code: 'SESSION_REQUIRED' });
  });
});

describe.each([
  ['native', nativePolicy],
  ['CASL', caslPolicy],
] as const)('%s policy through real HTTP and PG', (engine, policyFor) => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let a: Awaited<ReturnType<typeof school>>;
  let b: typeof a;
  let cookies: Record<keyof typeof a.people, string>;
  let foreignCookie: string;
  let signedLocalUrl: string;
  let overridePolicy: PolicyFactory | undefined;
  beforeAll(async () => {
    a = await school(database.db, storage, engine + '-A', fixtureHash);
    b = await school(database.db, storage, engine + '-B', fixtureHash);
    signedLocalUrl = await storage.getPresignedUrl(a.course.own.objectKey, 900);
    app = await buildApp({
      db: database.db,
      storageAdapter: storage,
      policyFor: (role) => (overridePolicy ?? policyFor)(role),
    });
    await app.listen({ port, host: '127.0.0.1' });
    cookies = {} as typeof cookies;
    for (const account of Object.keys(a.people) as (keyof typeof a.people)[])
      cookies[account] = (await signIn(a.code, account)).cookie;
    foreignCookie = (await signIn(b.code, 'student')).cookie;
  }, 30_000);
  afterAll(async () => {
    await app?.close();
  });
  const space = (id: string) => '/spaces/' + id;
  const run = (id: string) => '/workflows/runs/' + id;
  const asset = (id: string) => '/assets/' + id + '/content';
  async function expectLocalRouteMissing(cookie = '') {
    expect(storage.verifyPresignedUrl(signedLocalUrl)).toBe(a.course.own.objectKey);
    await json(fetch(signedLocalUrl, { headers: { cookie }, redirect: 'manual' }), 404);
  }
  async function bytes(path: string, cookie: string, expected: Buffer) {
    const res = await http(path, cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('location')).toBeNull();
    expect(expected.length).toBeGreaterThan(0);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(expected);
  }

  it('returns populated student fields but never peer details or the total budget; four real spaces enforce tenant and membership', async () => {
    const db = database.db;
    expect(await db.space.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } })).toBe(4);
    expect(
      await db.workflowRun.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } }),
    ).toBe(8);
    const managed = await json(http(space(a.course.id), cookies.admin));
    expect(managed.budgetPoints).toBe('1000');
    expect(managed.members.map((m: { userId: string }) => m.userId).sort()).toEqual(
      [a.people.student, a.people.peer].sort(),
    );
    const own = await json(http(space(a.course.id), cookies.student));
    expect(own).toEqual({
      id: a.course.id,
      name: a.code + '-COURSE',
      type: 'COURSE',
      myAvailablePoints: '83',
      myAdminFrozenPoints: '7',
      myTaskFrozenPoints: '11',
      mySettledPoints: '13',
    });
    expect(JSON.stringify(own)).not.toContain(a.people.peer);
    expect(await json(http(space(a.project.id), cookies.other))).toEqual({
      id: a.project.id,
      name: a.code + '-PROJECT',
      type: 'PROJECT',
      myAvailablePoints: '169',
      myAdminFrozenPoints: '7',
      myTaskFrozenPoints: '11',
      mySettledPoints: '13',
      myLimitPoints: '200',
      poolAvailablePoints: '963',
    });
    expect((await json(http(space(b.course.id), foreignCookie))).id).toBe(b.course.id);
    await forbidden(http(space(a.project.id), cookies.student));
    await forbidden(http(space(b.course.id), cookies.student));
    await forbidden(http(space(b.project.id), cookies.admin));
    expect((await json(http(run(a.course.own.run), cookies.student))).id).toBe(a.course.own.run);
    await forbidden(http(run(a.course.peer.run), cookies.student));
    await bytes(asset(a.course.own.asset), cookies.student, a.course.own.bytes);
    await forbidden(http(asset(a.course.peer.asset), cookies.student));
    await forbidden(http(asset(b.course.own.asset), cookies.student));
    await forbidden(http(asset(a.course.own.asset), cookies.ta));
    await expectLocalRouteMissing(cookies.ta);
    await expectLocalRouteMissing();
  });

  it('honors a narrower field policy and independently enforces row and write scope with a permissive policy', async () => {
    try {
      overridePolicy = (role) => {
        const base = policyFor(role);
        return {
          can: (action, subject, field) =>
            field !== 'myTaskFrozenPoints' && base.can(action, subject, field),
        };
      };
      const narrower = await json(http(space(a.course.id), cookies.student));
      expect(narrower.myAvailablePoints).toBe('83');
      expect(narrower).not.toHaveProperty('myTaskFrozenPoints');
      overridePolicy = () => ({ can: () => true });
      await forbidden(http(space(b.course.id), cookies.admin));
      await forbidden(http(run(a.course.peer.run), cookies.student));
      await forbidden(http(asset(a.course.peer.asset), cookies.ops));
      await forbidden(
        http(space(a.course.id) + '/submissions/' + a.course.submission + '/review', cookies.ta, {
          score: 90,
          comment: 'Scope check',
          recommended: false,
        }),
      );
    } finally {
      overridePolicy = undefined;
    }
  });

  it('checks current membership for the same student and the same nonempty work', async () => {
    const db = database.db;
    const where = {
      tenantId_spaceId_userId: {
        tenantId: a.tenantId,
        spaceId: a.course.id,
        userId: a.people.student,
      },
    };
    const path = asset(a.course.own.asset);
    try {
      for (const status of ['PENDING_EXIT', 'EXITED', 'ARCHIVED'] as const) {
        await db.spaceMember.update({ where, data: { status } });
        await forbidden(http(path, cookies.student));
      }
    } finally {
      await db.spaceMember.update({ where, data: { status: 'ACTIVE' } });
    }
    await bytes(path, cookies.student, a.course.own.bytes);
  });

  it('keeps a concurrent submission outside the current snapshot and enforces both read scopes', async () => {
    const path = space(a.course.id) + '/deliveries';
    for (const cookie of [cookies.ta, cookies.admin, cookies.ops, foreignCookie])
      await forbidden(http(path, cookie));
    const student = await json(http(path, cookies.student));
    expect(student.runs).toMatchObject([{ id: a.course.own.run, hasSubmission: true }]);
    expect(student.submissions).toMatchObject([{ id: a.course.submission }]);
    const db = database.db;
    const { assignmentId, studentId, spaceId, tenantId } = await db.workflowRun.findUniqueOrThrow({
      where: { id: a.course.peer.run },
    });
    let submitted: string | undefined;
    // Commit through a second connection exactly between the two list reads.
    const interleaved = db.$extends({
      query: {
        workflowRun: {
          async findMany({ args, query }) {
            const rows = await query(args);
            if (!submitted) {
              const entry = await db.submission.create({
                data: {
                  tenantId,
                  spaceId,
                  studentId,
                  assignmentId,
                  workflowRunId: a.course.peer.run,
                },
              });
              submitted = entry.id;
            }
            return rows;
          },
        },
      },
    });
    const reader = await buildApp({
      db: interleaved as unknown as typeof db,
      storageAdapter: storage,
      policyFor,
    });
    try {
      const result = await reader.inject({
        method: 'GET',
        url: '/api/v1' + path,
        headers: { cookie: cookies.teacher },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(submitted).toBeTruthy();
      const first = result.json();
      expect(first.submissions).toMatchObject([{ id: a.course.submission }]);
      expect(first.runs).not.toContainEqual(
        expect.objectContaining({ id: a.course.peer.run, hasSubmission: true }),
      );
      const second = await json(http(path, cookies.teacher));
      expect(second.submissions).toHaveLength(2);
      expect(second.submissions).toContainEqual(
        expect.objectContaining({ id: submitted, workflowRunId: a.course.peer.run }),
      );
      expect(second.runs).toContainEqual(
        expect.objectContaining({ id: a.course.peer.run, hasSubmission: true }),
      );
      const peer = await json(http(path, cookies.peer));
      expect(peer.submissions).toMatchObject([{ id: submitted }]);
      expect(peer.runs).toMatchObject([{ id: a.course.peer.run }]);
      console.log('DELIVERY SNAPSHOT', {
        engine,
        before: first.submissions.length,
        after: second.submissions.length,
        peer: peer.submissions.length,
      });
    } finally {
      await reader.close();
      if (submitted) await db.submission.delete({ where: { id: submitted } });
    }
  });

  it('B2 fences simultaneous grades and replays only the acknowledged adjacent revision', async () => {
    const { id: spaceId, submission: submissionId } = a.project;
    const list = space(spaceId) + '/submissions';
    const grade = list + '/' + submissionId + '/review';
    const db = database.db;
    const where = { tenantId: a.tenantId, spaceId, submissionId };
    const audit = () =>
      db.auditLog.count({
        where: { tenantId: a.tenantId, resourceId: submissionId, action: 'SUBMISSION_GRADED' },
      });
    const read = async () =>
      (await json(http(list, cookies.teacher))).find((s: { id: string }) => s.id === submissionId);
    const left = { score: 0, comment: 'Left', recommended: true };
    const right = { score: 89, comment: 'Right', recommended: false };
    const race = async (version?: number) => {
      const pair = [left, right].map((body) =>
        version === undefined ? body : { ...body, expectedVersion: version },
      );
      const replies = await Promise.all(pair.map((v) => http(grade, cookies.teacher, v)));
      expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
      const winner = replies.findIndex((r) => r.ok);
      expect(await replies[1 - winner]!.json()).toEqual({ code: 'REVIEW_CHANGED' });
      return winner === 0 ? left : right;
    };
    const first = await race();
    const saved = await read();
    expect(saved).toMatchObject({ id: submissionId, reviewVersion: 1, review: first });
    expect(await audit()).toBe(1);
    await json(http(grade, cookies.teacher, right), 409);
    for (const cookie of [cookies.ta, cookies.other, foreignCookie, cookies.next])
      await forbidden(http(grade, cookie, { ...left, expectedVersion: 1 }));
    await forbidden(
      http(space(a.course.id) + '/submissions/' + submissionId + '/review', cookies.teacher, {
        ...left,
        expectedVersion: 1,
      }),
    );
    const second = await race(1);
    const replay = { ...second, expectedVersion: 1 };
    const row = await db.submissionReview.findFirstOrThrow({ where });
    expect(await json(http(grade, cookies.teacher, replay))).toEqual({ id: row.id });
    expect(await db.submissionReview.findFirstOrThrow({ where })).toEqual(row);
    expect(await audit()).toBe(2);
    await json(http(grade, cookies.teacher, { ...first, expectedVersion: 2 }));
    await json(http(grade, cookies.teacher, { ...second, expectedVersion: 3 }));
    await json(http(grade, cookies.teacher, replay), 409);
    const current = await db.submissionReview.findFirstOrThrow({ where });
    const owner = (await json(http(list, cookies.other)))[0];
    const latest = await read();
    const writes = await audit();
    console.log(
      'B2 GRADE',
      JSON.stringify({ engine, submissionId, current, owner, latest, writes, first, second }),
    );
    expect(current).toMatchObject({ ...second, version: 4, reviewerId: a.people.teacher });
    expect(latest).toMatchObject({ id: submissionId, reviewVersion: 4, review: second });
    expect(owner).toMatchObject({ id: submissionId, review: second });
    expect(writes).toBe(4);
  });

  it('persists TA registration, rejects TA funding/approval/grades, and commits authorized changes exactly as observed', async () => {
    const db = database.db;
    const tenantId = a.tenantId;
    const spaceId = a.course.id;
    const path = space(spaceId);
    const { id } = await json(
      http(path + '/supplements', cookies.ta, { points: 19, evidence: 'signed receipt' }),
    );
    expect(
      await db.budgetSupplementRequest.findFirstOrThrow({ where: { tenantId, spaceId, id } }),
    ).toMatchObject({
      status: 'PENDING',
      registeredBy: a.people.ta,
      responsibleTeacherId: a.people.teacher,
      requestedPoints: 19,
    });
    const approve = path + '/supplements/' + id + '/approve';
    const member = path + '/members/' + a.people.student;
    const grade = path + '/submissions/' + a.course.submission + '/review';
    const review = { score: 87, comment: 'Good work', recommended: true };
    const fund = { points: 3, reason: 'Course credit' };
    await forbidden(http(approve, cookies.ta, undefined, 'POST'));
    const credit = (cookie: string, suffix: string, value: object = fund) =>
      http(member + suffix, cookie, value, 'POST', '', { 'idempotency-key': 'grant-1' });
    for (const suffix of ['/grant', '/grants']) {
      await forbidden(credit(cookies.ta, suffix));
      await forbidden(credit(cookies.admin, suffix));
      await json(credit(cookies.admin, suffix, { ...fund, approver: 'Dean' }), 400);
      await forbidden(credit(cookies.next, suffix));
    }
    await forbidden(http(grade, cookies.ta, review));
    await forbidden(
      http(
        space(b.course.id) + '/supplements/' + id + '/approve',
        cookies.admin,
        undefined,
        'POST',
      ),
    );
    expect(await db.submissionReview.count({ where: { tenantId, spaceId } })).toBe(0);
    expect(await db.walletLedgerEntry.count({ where: { tenantId, spaceId } })).toBe(0);
    expect((await db.budgetSupplementRequest.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PENDING',
    );
    const approved = await Promise.all(
      [1, 2].map(() => json(http(approve, cookies.admin, undefined, 'POST'))),
    );
    expect(approved).toEqual([{ id }, { id }]);
    expect(
      (await db.semesterBudget.findUniqueOrThrow({ where: { id: a.term } })).reserveAvailPoints,
    ).toBe(981n);
    expect((await db.space.findUniqueOrThrow({ where: { id: spaceId } })).budgetPoints).toBe(1019n);
    expect(
      await db.walletLedgerEntry.count({
        where: { tenantId, spaceId, eventType: 'RESERVE_SUPPLEMENT', deltaPoints: 19 },
      }),
    ).toBe(1);
    expect((await json(http(grade, cookies.teacher, review))).id).toBeTruthy();
    expect(
      await db.submissionReview.findFirstOrThrow({ where: { tenantId, spaceId } }),
    ).toMatchObject({ ...review, reviewerId: a.people.teacher });
    const [first, second] = await Promise.all(
      ['/grant', '/grants'].map((suffix) => json(credit(cookies.teacher, suffix))),
    );
    expect(first.id).toMatch(/^\d+$/);
    expect(second.id).toBe(first.id);
    expect(await json(credit(cookies.teacher, '/grants', { ...fund, points: 4 }), 409)).toEqual({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect((await json(http(path, cookies.student))).myAvailablePoints).toBe('86');
  });

  it('uses the same controlled URL before handover, during the ten-minute read-only window and at its deadline', async () => {
    const db = database.db;
    const path = asset(a.course.own.asset);
    const scope = space(a.course.id);
    await bytes(path, cookies.teacher, a.course.own.bytes);
    const { id } = await json(
      http(scope + '/handover', cookies.admin, { newOwnerId: a.people.next }),
    );
    const record = await db.spaceHandover.findFirstOrThrow({ where: { tenantId: a.tenantId, id } });
    expect(record.handoverReadUntil.getTime() - record.transferredAt.getTime()).toBe(600_000);
    await forbidden(
      http(scope + '/supplements', cookies.teacher, { points: 1, evidence: 'handover' }),
    );
    expect(
      (await json(http(scope + '/supplements', cookies.next, { points: 1, evidence: 'handover' })))
        .id,
    ).toBeTruthy();
    // Move the persisted window against the real database clock without sleeping for ten minutes.
    for (const secondsRemaining of [10, 0]) {
      const moved = await db.$executeRaw`UPDATE "SpaceHandover"
        SET "handoverReadUntil" = timezone('UTC', statement_timestamp()) + ${secondsRemaining} * interval '1 second',
            "transferredAt" = timezone('UTC', statement_timestamp()) + ${secondsRemaining} * interval '1 second' - interval '10 minutes'
        WHERE "tenantId" = ${a.tenantId} AND id = ${id}`;
      expect(moved).toBe(1);
      if (secondsRemaining) {
        await bytes(path, cookies.teacher, a.course.own.bytes);
        expect((await json(http(scope, cookies.teacher))).id).toBe(a.course.id);
      } else {
        await forbidden(http(path, cookies.teacher));
        await expectLocalRouteMissing(cookies.teacher);
        await forbidden(http(scope, cookies.teacher));
      }
    }
    await bytes(path, cookies.next, a.course.own.bytes);
  });

  it('restricts an OPEN ticket to operational status, ignores legacy grants and denies even a fresh owner grant', async () => {
    const db = database.db;
    const path = asset(a.course.own.asset);
    const target = run(a.course.own.run);
    await forbidden(http(path, cookies.ops));
    await forbidden(
      http('/ops/tickets/' + a.ticket + '/asset-consent', cookies.ops, {
        assetId: a.course.own.asset,
        minutes: 5,
      }),
    );
    await forbidden(
      http('/ops/tickets/' + a.ticket + '/asset-consent', cookies.peer, {
        assetId: a.course.own.asset,
        minutes: 5,
      }),
    );
    await forbidden(
      http('/ops/tickets/' + a.ticket + '/asset-consent', cookies.student, {
        assetId: a.course.own.asset,
        minutes: 5,
      }),
    );
    expect(
      (await db.opsTicket.findUniqueOrThrow({ where: { id: a.ticket } })).approvedAssetId,
    ).toBeNull();
    await db.opsTicket.update({
      where: { id: a.ticket },
      data: {
        consentingUserId: a.people.student,
        approvedAssetId: a.course.own.asset,
        assetReadUntil: new Date(Date.now() + 300000),
      },
    });
    await forbidden(http(path, cookies.ops));
    await forbidden(http(path + '?preview=1', cookies.ops));
    await bytes(path, cookies.student, a.course.own.bytes);
    expect((await json(http(target, cookies.ops))).id).toBe(a.course.own.run);
    await forbidden(http(path, cookies.otherOps));
    await forbidden(http(asset(a.course.peer.asset), cookies.ops));
    await forbidden(http(run(a.course.peer.run), cookies.ops));
    await forbidden(http(asset(b.course.own.asset), cookies.ops));
    const close = (cookie: string) =>
      http('/ops/tickets/' + a.ticket + '/close', cookie, undefined, 'POST');
    await forbidden(close(cookies.otherOps));
    expect(await json(close(cookies.ops))).toEqual({ id: a.ticket });
    expect(await json(close(cookies.ops))).toEqual({ id: a.ticket });
    expect(
      await db.opsTicket.findFirstOrThrow({ where: { tenantId: a.tenantId, id: a.ticket } }),
    ).toMatchObject({ status: 'CLOSED', closedAt: expect.any(Date) });
    expect(
      await db.auditLog.count({
        where: { tenantId: a.tenantId, action: 'OPS_TICKET_CLOSED', resourceId: a.ticket },
      }),
    ).toBe(1);
    await forbidden(http(path, cookies.ops));
    await expectLocalRouteMissing(cookies.ops);
    await forbidden(http(target, cookies.ops));
    expect(
      await db.auditLog.count({
        where: {
          tenantId: a.tenantId,
          actorId: a.people.ops,
          action: 'ASSET_READ',
          resourceId: a.course.own.asset,
        },
      }),
    ).toBe(0);
  });

  it('projects populated school incidents, isolates tickets and revokes detail access on close', async () => {
    const { db } = database;
    const target = a.project.peer.run;
    await db.workflowRun.update({
      where: { id: target },
      data: {
        intentSnapshot: { prompt: 'PRIVATE_STUDIO_TEXT' },
        settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
      },
    });
    await db.nodeRun.update({
      where: { id: a.project.peer.node },
      data: { settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED' },
    });
    const dlq = await db.transactionalOutbox.create({
      data: {
        tenantId: a.tenantId,
        aggregateId: target,
        aggregateType: 'WorkflowRun',
        eventType: 'WORKFLOW_QUEUED',
        status: 'DEAD_LETTER',
        payloadJson: { prompt: 'PRIVATE_STUDIO_TEXT' },
        lastError: 'PRIVATE_PROVIDER_TEXT',
      },
    });
    for (const actor of [cookies.teacher, cookies.student, cookies.admin, cookies.ta])
      await forbidden(http('/ops/overview', actor));
    const overview = await json(http('/ops/overview', cookies.ops));
    expect(overview.semesters).toContainEqual(
      expect.objectContaining({ id: a.term, totalPoolPoints: '8000' }),
    );
    expect(overview).toMatchObject({
      incidentCount: 1,
      dlqCount: 1,
      incidents: [{ id: target }],
      fees: [{ id: a.project.peer.node }],
      deadLetters: [{ id: dlq.id }],
    });
    expect(JSON.stringify(overview)).not.toMatch(
      /PRIVATE_|objectKey|studentId|intentSnapshot|lastError|payloadJson/,
    );
    const open = (id: string) =>
      http('/ops/tickets', cookies.ops, { targetTaskId: id, reason: 'Triage delivery' });
    await forbidden(open(b.course.peer.run));
    await forbidden(open(a.project.own.run));
    const [ticket, duplicate] = await Promise.all([json(open(target)), json(open(target))]);
    expect(duplicate).toEqual(ticket);
    const path = '/ops/tickets/' + ticket.id;
    await forbidden(http(path, cookies.otherOps));
    await forbidden(http(path, cookies.teacher));
    const detail = await json(http(path, cookies.ops));
    expect(detail.run.id).toBe(target);
    expect(detail.nodes[0].id).toBe(a.project.peer.node);
    expect(JSON.stringify(detail)).not.toMatch(
      /PRIVATE_|objectKey|assets|intentSnapshot|studentId/,
    );
    await json(http(path + '/close', cookies.ops, undefined, 'POST'));
    await forbidden(http(path, cookies.ops));
    await forbidden(http(run(target), cookies.ops));
    await forbidden(http(asset(a.project.peer.asset), cookies.ops));
    expect(
      (await json(http('/ops/overview', cookies.ops))).tickets.map((t: { id: string }) => t.id),
    ).not.toContain(ticket.id);
  });

  it('enforces one active attempt in PG while preserving past attempts', async () => {
    const db = database.db;
    const data = {
      tenantId: a.tenantId,
      workflowRunId: a.course.own.run,
      stepIndex: 0,
      modelId: 'image',
    };
    await expect(db.nodeRun.create({ data })).rejects.toMatchObject({ code: 'P2002' });
    await db.nodeRun.update({ where: { id: a.course.own.node }, data: { isActiveAttempt: false } });
    await db.nodeRun.create({ data });
    expect(await db.nodeRun.count({ where: { ...data, isActiveAttempt: true } })).toBe(1);
    expect(await db.nodeRun.count({ where: data })).toBe(2);
  });
});
