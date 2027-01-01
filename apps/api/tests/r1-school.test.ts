import { beforeAll, afterAll, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { hashPassword } from '../src/modules/auth-edu/password.js';
import { buildApp } from '../src/app.js';
import { RunAcceptedSchema, DefaultSchoolPolicy } from '@campus-ai/shared';
import { createTestDatabase } from './database.js';
import {
  school,
  request,
  submit,
  space,
  json,
  image,
  video,
  testPort,
  invariant,
} from './ledger-fixture.js';

let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
beforeAll(async () => {
  fixture = await createTestDatabase('wp3');
  app = await buildApp({ db: fixture.db });
  await app.listen({ host: '127.0.0.1', port: testPort });
}, 120000);
afterAll(async () => {
  try {
    await app?.close();
  } finally {
    await fixture?.dispose();
  }
}, 30000);

it('forbids staff from issuing student passwords, revokes sessions permanently without deleting work', async () => {
  const { db } = fixture;
  const a = await school(db, 'R1A'),
    b = await school(db, 'R1B');
  const c = await space(db, a, 'COURSE', 1000);
  await json(request(a.teacher, c.path + '/roster/import', { csv: 'S2999,Test' }));
  const placeholder = await db.user.findFirstOrThrow({
    where: { tenantId: a.tenantId, account: 'S2999' },
  });
  const input = { account: 'S2999', displayName: 'Test', role: 'STUDENT', password: randomUUID() };
  await json(request(a.teacher, '/accounts', input), 403);
  await json(request(a.admin, '/accounts', { ...input, role: 'PLATFORM_OPS' }), 400);
  await json(request(a.admin, '/accounts', input), 403);
  expect(placeholder.passwordHash).toBe('UNPROVISIONED');
  const staff = { ...input, account: 'TA123', role: 'TA' };
  const issued = await json(request(a.admin, '/accounts', staff));
  expect(issued.id).not.toBe(placeholder.id);
  await json(request(a.admin, '/accounts', { ...staff, password: randomUUID() }), 409);
  // Simulate an existing historical campus login. Creation through the admin API must still fail.
  await db.user.update({
    where: { id: placeholder.id },
    data: { passwordHash: await hashPassword(input.password) },
  });
  await json(request(a.admin, '/accounts', { ...input, password: randomUUID() }), 403);
  const list = await json(request(a.admin, '/accounts'));
  expect(list).toContainEqual({
    id: placeholder.id,
    account: 'S2999',
    displayName: 'Test',
    role: 'STUDENT',
    status: 'ACTIVE',
    provisioned: true,
  });
  expect(JSON.stringify(list)).not.toContain('password');
  expect(await json(request(b.admin, '/accounts'))).not.toContainEqual(
    expect.objectContaining({ id: placeholder.id }),
  );
  const login = () =>
    request(a.teacher, '/auth/login', {
      tenantCode: 'R1A',
      account: input.account,
      password: input.password,
    });
  const session = await login();
  expect(session.status).toBe(200);
  const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
  const user = { ...a.students[0]!, cookie };
  expect((await json(request(user, '/auth/me'))).user.userId).toBe(placeholder.id);
  const path = '/accounts/' + placeholder.id + '/status';
  const change = { disabled: true, reason: 'Roster verification' };
  await json(request(b.admin, path, change), 403);
  await json(request(a.teacher, path, change), 403);
  await json(request(a.admin, path, change));
  await json(request(user, '/auth/me'), 401);
  await json(login(), 403);
  await json(request(a.admin, path, { ...change, disabled: false }));
  await json(request(user, '/auth/me'), 401);
  expect((await login()).status).toBe(200);
  expect(
    await db.spaceMember.count({
      where: { spaceId: c.spaceId, userId: placeholder.id, status: 'ACTIVE' },
    }),
  ).toBe(1);
  expect(
    await db.auditLog.count({
      where: { resourceId: placeholder.id, action: 'ACCOUNT_DISABLED', reason: change.reason },
    }),
  ).toBe(1);
  await invariant(db, a);
}, 30000);

it('updates a task, treats the due date as informational, isolates groups and recovers an exited member balance', async () => {
  const { db } = fixture;
  const a = await school(db, 'R1C'),
    c = await space(db, a, 'COURSE', 1000);
  const [p, q] = [a.students[0]!, a.students[1]!];
  await json(request(a.teacher, c.path + '/rename', { name: 'New title' }));
  const path = c.path + '/assignments/' + c.assignmentId + '/update';
  const body = {
    title: 'Version 2',
    requirements: 'One scene',
    dueAt: '2025-01-01T00:00:00.000Z',
    isOpen: false,
  };
  await json(request(p, path, body), 403);
  await json(request(a.teacher, path, body));
  expect((await json(request(p, c.path + '/assignments')))[0]).toMatchObject(body);
  const grant = c.path + '/members/' + p.userId + '/allowance';
  await json(request(a.teacher, grant, { action: 'GRANT', points: 200, reason: 'Exercise' }));
  const input = { ...c.input, steps: [{ modelId: image, quantity: 1 }] };
  expect(await json(submit(p, input, 'closed'), 409)).toMatchObject({ code: 'ASSIGNMENT_CLOSED' });
  await json(request(a.teacher, path, { isOpen: true }));
  const group = { userId: p.userId, groupName: 'Group A' };
  await json(request(q, c.path + '/groups', group), 403);
  await json(request(a.teacher, c.path + '/groups', group));
  expect(await json(request(p, c.path + '/groups'))).toEqual([group]);
  expect(await json(request(q, c.path + '/groups'))).toEqual([
    { userId: q.userId, groupName: null },
  ]);
  expect((await json(submit(p, input, 'late'), 202)).frozenPoints).toBe(13);
  const remove = c.path + '/members/' + p.userId + '/remove';
  expect((await json(request(a.teacher, remove, { reason: 'End participation' }))).status).toBe(
    'PENDING_EXIT',
  );
  await json(request(p, c.path), 403);
  await json(request(p, c.path + '/groups'), 403);
  expect(
    (await db.spaceMember.findFirstOrThrow({ where: { spaceId: c.spaceId, userId: p.userId } }))
      .taskFrozenPoints,
  ).toBe(13n);
  await json(
    request(a.teacher, c.path + '/members/' + q.userId + '/allowance', {
      action: 'GRANT',
      points: 50,
      reason: 'Transfer',
    }),
  );
  expect(
    await json(request(a.teacher, c.path + '/members/' + q.userId + '/remove', { reason: 'Move' })),
  ).toEqual({ status: 'EXITED' });
  expect(
    (await db.spaceBalance.findFirstOrThrow({ where: { spaceId: c.spaceId } })).unallocatedPoints,
  ).toBe(800n);
  await invariant(db, a);
}, 30000);

it('keeps term budgets immutable, scopes policy edits and freezes the quoted price before enqueue', async () => {
  const { db } = fixture;
  const a = await school(db, 'R1D'),
    b = await school(db, 'R1E');
  const budget = { termCode: '2027-Spring', regularPoints: 900, reservePoints: 100 };
  await json(request(a.teacher, '/semesters', budget), 403);
  const term = await json(request(a.admin, '/semesters', budget));
  expect(await json(request(a.admin, '/semesters/' + term.id))).toMatchObject({
    totalPoolPoints: '1000',
    regularAvailPoints: '900',
    reserveAvailPoints: '100',
  });
  await json(request(a.admin, '/semesters', budget), 409);
  const c = await space(db, a, 'PROJECT', 5000),
    p = a.students[0]!;
  const url = '/semesters/' + a.semesterId + '/policy';
  const policy = {
    ...DefaultSchoolPolicy,
    version: 'r1-1',
    models: [
      { modelId: image, enabled: true, unitPoints: 17, resolutions: ['1024x1024'] },
      { modelId: video, enabled: true, maxSeconds: 10 },
    ],
    stages: [{ name: 'Draft', allowedModelIds: [image] }],
  };
  const save = { previousVersion: 'baseline', policy };
  await json(request(b.admin, url, save), 403);
  await json(request(a.teacher, url, save), 403);
  await json(request(a.admin, url, { ...save, policy: { ...policy, stopPercent: 99 } }), 400);
  await json(request(a.admin, url, save));
  await json(request(a.admin, url, save), 409);
  expect((await json(request(a.admin, url))).level).toBe('NORMAL');
  expect(await json(request(p, c.path + '/policy'))).toEqual(policy);
  const edit = c.path + '/assignments/' + c.assignmentId + '/update';
  await json(
    request(a.teacher, edit, {
      stage: 'Draft',
      limits: { perDay: 1, perRun: 2, resolutions: ['1024x1024'] },
    }),
  );
  const input = { ...c.input, steps: [{ modelId: image, quantity: 2, resolution: '1024x1024' }] };
  for (const [key, step, error] of [
    ['stage', { modelId: video, quantity: 1 }, 'MODEL_NOT_ALLOWED'],
    [
      'unsupported',
      { modelId: image, quantity: 1, resolution: '999x999' },
      'UNSUPPORTED_RESOLUTION',
    ],
    ['missing', { modelId: image, quantity: 1 }, 'RESOLUTION_LIMIT'],
    ['quantity', { modelId: image, quantity: 3, resolution: '1024x1024' }, 'RUN_QUANTITY_LIMIT'],
  ] as const)
    expect(await json(submit(p, { ...input, steps: [step] }, key), 409)).toEqual({ code: error });
  const pair = await Promise.all([submit(p, input, 'race01'), submit(p, input, 'race02')]);
  expect(pair.map((r) => r.status).sort()).toEqual([202, 409]);
  const winner = pair[0]!.status === 202 ? 0 : 1;
  const receipt = RunAcceptedSchema.parse(await pair[winner]!.json());
  expect(receipt.frozenPoints).toBe(34);
  expect(await pair[1 - winner]!.json()).toEqual({ code: 'DAILY_RUN_LIMIT' });
  await json(
    request(a.admin, url, {
      previousVersion: policy.version,
      policy: { ...policy, version: 'r1-2', models: [{ modelId: image, enabled: false }] },
    }),
  );
  expect(await json(submit(p, input, winner === 0 ? 'race01' : 'race02'), 202)).toEqual(receipt);
  expect(await json(submit(p, input, 'blocked'), 409)).toEqual({ code: 'MODEL_NOT_ALLOWED' });
  const run = await db.workflowRun.findUniqueOrThrow({ where: { id: receipt.runId } });
  expect(run.intentSnapshot).toMatchObject({
    priceVersion: 'r1-1',
    steps: [{ unitPoints: 17, quantity: 2, points: 34 }],
  });
  await invariant(db, a);
}, 30000);

it('separates assistant membership from student funds, serializes rejection against approval and scopes exports', async () => {
  const { db } = fixture,
    a = await school(db, 'R1F'),
    other = await school(db, 'R1G'),
    ta = await a.person('TA100', 'TA');
  const c = await space(db, a, 'COURSE', 1000),
    path = c.path,
    url = path + '/assistants';
  await json(request(ta, path), 403);
  await json(request(other.teacher, url, { account: ta.account }), 403);
  await json(request(a.teacher, url, { account: a.students[0]!.account }), 403);
  await json(request(a.teacher, url, { account: ta.account }));
  expect(await json(request(a.teacher, url))).toEqual([
    { id: ta.userId, account: ta.account, displayName: ta.displayName },
  ]);
  expect(await json(request(ta, path + '/roster'))).toHaveLength(2);
  await json(request(ta, path + '/runs'), 403);
  const item = await json(request(ta, path + '/supplements', { points: 25, evidence: 'test' }));
  const base = path + '/supplements/' + item.id;
  await json(request(ta, base + '/reject', { reason: 'test' }), 403);
  await json(request(a.admin, base + '/reject', { reason: 'hold' }));
  await json(request(a.admin, base + '/reject', { reason: 'hold' }));
  await json(request(a.admin, base + '/approve', undefined, 'POST'), 409);
  expect((await json(request(a.teacher, path + '/supplements')))[0].status).toBe('REJECTED');
  for (const who of [other.teacher, a.admin, ta, a.students[0]!])
    await json(request(who, path + '/progress.csv'), 403);
  const res = await request(a.teacher, path + '/progress.csv');
  expect(res.headers.get('content-type')).toContain('text/csv');
  expect((await res.text()).split('\r\n')).toHaveLength(1);
  await json(request(a.teacher, path + '/members/' + ta.userId + '/remove', { reason: 'change' }));
  await json(request(ta, path + '/roster'), 403);
  expect(await db.memberWallet.count({ where: { spaceId: c.spaceId, userId: ta.userId } })).toBe(0);
  expect((await db.space.findUniqueOrThrow({ where: { id: c.spaceId } })).budgetPoints).toBe(1000n);
  await invariant(db, a);
}, 30000);

it('keeps studio drafts private, rejects stale writes and exposes only explicit or submitted immutable versions', async () => {
  const { db } = fixture,
    a = await school(db, 'BOARDS'),
    b = await school(db, 'OTHERBOARDS');
  const c = await space(db, a, 'COURSE', 1000);
  const student = a.students[0]!,
    peer = a.students[1]!,
    ops = await a.person('operator', 'PLATFORM_OPS');
  const url = c.path + '/assignments/' + c.assignmentId + '/board',
    list = c.path + '/teaching-snapshots';
  const content = {
    draft: 'First',
    shots: ['One', 'Two'],
    styleRef: '',
    lockStyle: true,
    camera: 'zoom',
    ratio: '16:9',
    narration: '',
    soundtrack: '',
  };
  const save = (version: number, draft: string, share = false) =>
    request(student, url, { content: { ...content, draft }, version, share });
  expect(await json(request(student, url))).toBeNull();
  expect(await json(save(0, 'Private'))).toMatchObject({ version: 1 });
  expect((await json(request(student, url))).content.draft).toBe('Private');
  expect(await json(request(peer, url))).toBeNull();
  for (const u of [ops, a.teacher, b.teacher, a.admin]) await json(request(u, url), 403);
  for (const u of [ops, b.teacher, a.admin]) await json(request(u, list), 403);
  expect(await json(request(a.teacher, list))).toEqual([]);
  await json(save(0, 'Stale'), 409);
  // Same text with stale consent cannot publish a previously private revision.
  expect(await json(save(0, 'Private', true), 409)).toEqual({ code: 'DRAFT_CHANGED' });
  expect(await json(request(a.teacher, list))).toEqual([]);
  await json(save(1, 'Shared', true));
  await json(save(1, 'Shared', true));
  expect(await json(request(student, url))).toMatchObject({ version: 2 });
  expect(await json(save(0, 'Shared', true), 409)).toEqual({ code: 'DRAFT_CHANGED' });
  await json(save(2, 'Next private'));
  expect(await json(request(a.teacher, list))).toEqual([
    expect.objectContaining({ source: 'TEACHING', content: { ...content, draft: 'Shared' } }),
  ]);
  expect(await json(request(peer, list))).toEqual([]);
  const grant = c.path + '/members/' + student.userId + '/allowance';
  await json(request(a.teacher, grant, { action: 'GRANT', points: 400, reason: 'board' }));
  const { runId } = await json(submit(student, { ...c.input, board: content }, randomUUID()), 202);
  expect(await json(request(a.teacher, list))).toHaveLength(1);
  await db.submission.create({
    data: {
      tenantId: a.tenantId,
      spaceId: c.spaceId,
      studentId: student.userId,
      assignmentId: c.assignmentId,
      workflowRunId: runId,
    },
  });
  await json(save(3, 'Revised'));
  const visible = await json(request(a.teacher, list));
  expect(visible).toHaveLength(2);
  expect(visible).toContainEqual(expect.objectContaining({ source: 'SUBMISSION', content }));
  expect(JSON.stringify(visible)).not.toContain('Revised');
  await invariant(db, a);
}, 40000);

it('shares a daily cap across assignments, with independent students, spaces and replay receipts', async () => {
  const { db } = fixture,
    a = await school(db, 'DAILY-LIMIT'),
    c = await space(db, a, 'PROJECT', 1000),
    other = await space(db, a, 'PROJECT', 1000);
  const limit = c.path + '/daily-limit',
    p = a.students[0]!,
    q = a.students[1]!;
  for (const actor of [a.admin, p]) await json(request(actor, limit, { dailyRunLimit: 1 }), 403);
  await json(request(a.teacher, limit, { dailyRunLimit: 0 }), 400);
  await json(request(a.teacher, limit, { dailyRunLimit: 1 }));
  expect((await json(request(p, c.path))).dailyRunLimit).toBe(1);
  const { id } = await json(
    request(a.teacher, c.path + '/assignments', {
      title: 'Another',
      isClassroomMode: true,
      allowedModelIds: [image],
      billingUnit: 'PER_STEP',
    }),
  );
  const one = { ...c.input, steps: [{ modelId: image, quantity: 1 }] },
    two = { ...one, assignmentId: id };
  const results = await Promise.all([submit(p, one, 'first'), submit(p, two, 'second')]);
  expect(results.map((x) => x.status).sort()).toEqual([202, 409]);
  const i = results[0]!.status === 202 ? 0 : 1;
  expect(await results[1 - i]!.json()).toEqual({ code: 'SPACE_DAILY_LIMIT' });
  expect(await json(submit(p, i ? two : one, i ? 'second' : 'first'), 202)).toEqual(
    await results[i]!.json(),
  );
  await json(submit(q, two, 'other'), 202);
  await json(submit(p, { ...other.input, steps: one.steps }, 'first'), 202);
  await json(request(a.teacher, limit, { dailyRunLimit: null }));
  expect((await json(request(p, c.path))).dailyRunLimit).toBeUndefined();
  await invariant(db, a);
}, 40000);

it('opens and revokes final models without repricing a prior receipt', async () => {
  const { db } = fixture,
    a = await school(db, 'STAGES'),
    c = await space(db, a, 'PROJECT', 5000),
    p = a.students[0]!;
  const url = '/semesters/' + a.semesterId + '/policy',
    edit = c.path + '/assignments/' + c.assignmentId + '/update';
  const policy = {
    ...DefaultSchoolPolicy,
    version: 'art1',
    models: [
      {
        modelId: video,
        enabled: true,
        unitPoints: 21,
        resolutions: ['720p', '1080p'],
        maxSeconds: 10,
      },
    ],
    stages: [
      { name: 'Draft', allowedModelIds: [image] },
      { name: 'Final', allowedModelIds: [image, video] },
    ],
  };
  await json(request(a.admin, url, { previousVersion: 'baseline', policy }));
  await json(request(a.teacher, edit, { stage: 'Draft' }));
  const step = { modelId: video, quantity: 1, resolution: '720p', durationSeconds: 5 },
    clip = { ...c.input, steps: [step] };
  expect(await json(submit(p, clip, 'draft'), 409)).toEqual({ code: 'MODEL_NOT_ALLOWED' });
  await json(
    request(a.teacher, edit, { stage: 'Final', limits: { maxSeconds: 5, resolutions: ['720p'] } }),
  );
  for (const [name, delta, error] of [
    ['duration', { durationSeconds: 10 }, 'DURATION_LIMIT'],
    ['resolution', { resolution: '1080p' }, 'RESOLUTION_LIMIT'],
    ['too-long', { durationSeconds: 15 }, 'UNSUPPORTED_DURATION'],
  ] as const)
    expect(await json(submit(p, { ...clip, steps: [{ ...step, ...delta }] }, name), 409)).toEqual({
      code: error,
    });
  const receipt = await json(submit(p, clip, 'granted'), 202);
  expect(receipt.frozenPoints).toBe(21);
  await json(
    request(a.admin, url, {
      previousVersion: 'art1',
      policy: { ...policy, version: 'art2', models: [{ ...policy.models[0], unitPoints: 42 }] },
    }),
  );
  await json(request(a.teacher, edit, { stage: 'Draft', limits: null }));
  expect(await json(submit(p, clip, 'revoked'), 409)).toEqual({ code: 'MODEL_NOT_ALLOWED' });
  expect(await json(submit(p, clip, 'granted'), 202)).toEqual(receipt);
  expect(
    (await db.workflowRun.findUniqueOrThrow({ where: { id: receipt.runId } })).intentSnapshot,
  ).toMatchObject({ priceVersion: 'art1', stage: 'Final', steps: [{ ...step, unitPoints: 21 }] });
  await invariant(db, a);
}, 30000);
