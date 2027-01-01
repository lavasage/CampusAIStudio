import { afterAll, beforeAll, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { createTestDatabase } from './database.js';
import { school, type School, type Person, invariant } from './ledger-fixture.js';
import { takeTestCode } from '../src/modules/auth-edu/verification.js';

let fixture: Awaited<ReturnType<typeof createTestDatabase>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  s: School,
  b: School;
type Actor = Pick<Person, 'cookie'>;
const password = randomUUID();
function call(who: Actor | null, path: string, body?: Record<string, unknown>) {
  return app.inject({
    method: body ? 'POST' : 'GET',
    url: '/api/v1' + path,
    headers: { cookie: who?.cookie ?? '', 'idempotency-key': randomUUID() },
    ...(body ? { payload: body } : {}),
  });
}
async function ok(who: Actor | null, path: string, body?: Record<string, unknown>, expected = 200) {
  const res = await call(who, path, body);
  expect(res.statusCode, path + ' ' + res.json().code).toBe(expected);
  return res.json();
}
async function register(contact: string) {
  await ok(null, '/auth/challenges', { contact, purpose: 'REGISTER' });
  const code = takeTestCode(contact, 'REGISTER');
  if (!code) throw Error('Missing in-process delivery');
  const res = await call(null, '/auth/register', {
    contact,
    code,
    password,
    confirmPassword: password,
  });
  expect(res.statusCode).toBe(200);
  return { cookie: String(res.headers['set-cookie']).split(';')[0]! };
}
async function space(type = 'COURSE') {
  const { id } = await ok(s.teacher, '/spaces', {
    semesterId: s.semesterId,
    type,
    name: 'Studio ' + randomUUID(),
  });
  return '/spaces/' + id;
}
const identity = '/student/identity',
  mine = '/student/invitations';
async function claim(who: Actor, studentNumber: string, name: string, by: Actor = s.admin) {
  expect((await ok(who, identity, { studentNumber, name })).status).toBe('PENDING');
  const item = (await ok(by, '/identity-claims')).find(
    (c: { studentNumber: string }) => c.studentNumber === studentNumber,
  );
  expect(item?.name).toBe(name);
  await ok(by, '/identity-claims/' + item.id + '/decide', {
    approve: true,
    reason: 'In-person record checked',
  });
  expect((await ok(who, identity)).status).toBe('VERIFIED');
  return (await ok(who, '/auth/me')).user.userId as string;
}
const invite = (a: string, mode: string, extra: Record<string, unknown> = {}) =>
  ok(s.teacher, a + '/invitations', {
    mode,
    expiresAt: new Date(Date.now() + 600000).toISOString(),
    ...extra,
  });
beforeAll(async () => {
  fixture = await createTestDatabase('wp3');
  s = await school(fixture.db, 'R1CAMPUS', 0);
  b = await school(fixture.db, 'R1OTHER', 0);
  vi.stubEnv('CAS_TENANT_CODE', 'R1CAMPUS');
  vi.stubEnv('CAS_VERIFICATION_MODE', 'mock');
  vi.stubEnv('CAS_TEST_INBOX', '1');
  app = await buildApp({ db: fixture.db });
}, 120000);
afterAll(async () => {
  await app?.close();
  await fixture?.dispose();
  vi.unstubAllEnvs();
}, 30000);

it('binds one verified contact to two prior rosters, preserves old IDs, rejects impostors and a silent rejoin', async () => {
  const { db } = fixture,
    one = await space(),
    two = await space(),
    n = 'R2401',
    name = 'Ada';
  for (const path of [one, two])
    await ok(s.teacher, path + '/roster/import', { csv: n + ',' + name });
  const earlier = await db.user.findFirstOrThrow({ where: { tenantId: s.tenantId, account: n } });
  expect(earlier.passwordHash).toBe('UNPROVISIONED');
  const me = await register('ada@campus.test');
  expect((await ok(me, identity)).status).toBe('UNBOUND');
  await ok(me, '/spaces', undefined, 403);
  await ok(me, one, undefined, 403);
  await ok(
    me,
    '/workflows/runs',
    {
      spaceId: one.split('/')[2],
      assignmentId: 'test',
      prompt: 'Private',
      steps: [{ modelId: 'seedream-5.5', quantity: 1 }],
    },
    403,
  );
  await ok(b.teacher, '/identity-claims', undefined, 401);
  const uid = await claim(me, n, name, s.teacher);
  expect(uid).toBe(earlier.id);
  const getIds = async () =>
    (await ok(me, '/spaces')).map((x: { id: string }) => '/spaces/' + x.id).sort();
  expect(await getIds()).toEqual([one, two].sort());
  const before = await db.walletLedgerEntry.count({ where: { targetStudent: uid } });
  await Promise.all(
    [1, 2].map(() => ok(s.teacher, one + '/roster/import', { csv: n + ',' + name })),
  );
  expect(await db.memberWallet.count({ where: { userId: uid } })).toBe(2);
  expect(await db.walletLedgerEntry.count({ where: { targetStudent: uid } })).toBe(before);
  expect((await ok(s.teacher, one + '/admission')).roster[0].status).toBe('JOINED');
  const impostor = await register('13900004001');
  expect((await ok(impostor, identity, { studentNumber: n, name })).status).toBe('CONFLICT');
  const bad = (await ok(s.admin, '/identity-claims')).find(
    (o: { studentNumber: string }) => o.studentNumber === n,
  );
  await ok(
    s.admin,
    '/identity-claims/' + bad.id + '/decide',
    { approve: true, reason: 'Invalid match' },
    409,
  );
  await ok(impostor, one, undefined, 403);
  await ok(s.teacher, one + '/roster/import', { csv: n + ',Wrong' });
  expect((await ok(s.teacher, one + '/admission')).roster[0].status).toBe('CONFLICT');
  expect((await ok(me, '/auth/me')).user.displayName).toBe(name);
  await ok(s.teacher, one + '/members/' + uid + '/remove', { reason: 'Transfer' });
  await ok(s.teacher, one + '/roster/import', { csv: n + ',' + name });
  expect(await getIds()).toEqual([two]);
  await ok(s.teacher, one + '/restore-member', { reason: 'Approved return', studentNumber: n });
  expect(await getIds()).toEqual([one, two].sort());
  await ok(s.admin, '/accounts/' + uid + '/status', { disabled: true, reason: 'Temporary hold' });
  await ok(me, two, undefined, 401);
  expect(await db.memberWallet.count({ where: { userId: uid } })).toBe(2);
  expect(await db.account.count({ where: { userId: uid } })).toBe(1);
  await invariant(db, s);
}, 40000);

it('serves a later roster without further checks, enforces joins, revocation, review and private project offers', async () => {
  const a = await register('studentB@campus.test'),
    b = await register('studentC@campus.test');
  const aid = await claim(a, 'R2402', 'Bo'),
    bid = await claim(b, 'R2403', 'Ci');
  const first = await space(),
    second = await space(),
    project = await space('PROJECT'),
    third = await space();
  await ok(s.teacher, first + '/roster/import', { csv: 'R2402,Bo\nR2403,Ci' });
  expect((await ok(a, first)).id).toBe(first.slice(8));
  const roster = await invite(second, 'ROSTER');
  await ok(a, mine + '/respond', { code: roster.code, accept: true }, 403);
  const review = await invite(second, 'REVIEW');
  await ok(a, mine + '/respond', { code: roster.code, accept: true }, 409);
  expect((await ok(a, mine + '/respond', { code: review.code, accept: true })).status).toBe(
    'PENDING',
  );
  const pending = (await ok(s.teacher, second + '/admission')).requests[0];
  await ok(a, second, undefined, 403);
  await ok(s.teacher, second + '/requests/' + pending.id + '/decide', { approve: true });
  expect((await ok(a, second)).myAvailablePoints).toBe('0');
  const limited = await invite(third, 'OPEN', { memberLimit: 1 });
  const results = await Promise.all(
    [a, b].map((w) => call(w, mine + '/respond', { code: limited.code, accept: true })),
  );
  expect(results.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  await ok(s.teacher, third + '/invitations/' + limited.id + '/revoke', {});
  await ok(b, mine + '/respond', { code: limited.code, accept: true }, 409);
  const expired = await invite(third, 'OPEN');
  await fixture.db.invitation.update({
    where: { id: expired.id },
    data: { expiresAt: new Date(0) },
  });
  await ok(b, mine + '/respond', { code: expired.code, accept: true }, 409);
  const closed = await invite(third, 'CLOSED');
  await ok(a, mine + '/respond', { code: closed.code, accept: true }, 409);
  const item = await invite(project, 'TARGET', {
    targetId: aid,
    description: 'Research',
    identity: 'Artist',
  });
  await ok(b, mine + '/preview', { code: item.code }, 403);
  await ok(b, mine + '/respond', { code: item.code, accept: true }, 403);
  const view = await ok(a, mine + '/preview', { code: item.code });
  expect(view).toMatchObject({
    description: 'Research',
    quotaRule: 'SHARED_LIMIT',
    status: 'OPEN',
  });
  expect(Object.keys(view)).not.toContain('members');
  await ok(a, mine + '/respond', { code: item.code, accept: true });
  expect((await ok(a, project)).myLimitPoints).toBe('0');
  expect((await ok(a, '/spaces')).map((v: { id: string }) => v.id)).toEqual(
    expect.arrayContaining([first.slice(8), second.slice(8), project.slice(8)]),
  );
  const other = await invite(project, 'TARGET', { targetId: bid });
  expect((await ok(b, mine + '/respond', { code: other.code, accept: false })).status).toBe(
    'REJECTED',
  );
  await ok(b, project, undefined, 403);
  await ok(s.teacher, project + '/roster/import', { csv: 'R2403,Ci' }, 403);
  await ok(
    s.teacher,
    project + '/roster/import',
    { rows: [{ studentNumber: 'R2403', name: 'Ci' }] },
    403,
  );
  await ok(
    s.teacher,
    project + '/restore-member',
    { studentNumber: 'R2403', reason: 'No bypass' },
    403,
  );
  expect(
    await fixture.db.spaceMember.count({ where: { spaceId: project.slice(8), userId: bid } }),
  ).toBe(0);
  expect(await fixture.db.rosterEntry.count({ where: { spaceId: project.slice(8) } })).toBe(0);
  await ok(b, project, undefined, 403);
  await ok(a, project + '/exit', {});
  await ok(a, project, undefined, 403);
  await ok(a, first);
  await invariant(fixture.db, s);
}, 40000);

it('serializes final group place, isolates leader authority, locks and releases teams with zero ledger mutations', async () => {
  const course = await space();
  const a = await register('groupA@campus.test'),
    b = await register('groupB@campus.test');
  await claim(a, 'G2401', 'Al');
  await claim(b, 'G2402', 'Be');
  await ok(s.teacher, course + '/roster/import', { csv: 'G2401,Al\nG2402,Be' });
  const url = course + '/teams',
    rules = {
      minSize: 1,
      maxSize: 1,
      maxGroups: 3,
      allowCreate: true,
      allowJoin: true,
      deadline: null,
      locked: false,
    };
  const count = () => fixture.db.walletLedgerEntry.count({ where: { spaceId: course.slice(8) } });
  const before = await count();
  await ok(s.teacher, url, { action: 'CONFIGURE', rules });
  const { id: groupId } = await ok(s.teacher, url, { action: 'CREATE', name: 'Alpha' });
  const r = await Promise.all([a, b].map((w) => call(w, url, { action: 'JOIN', groupId })));
  expect(r.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  const leader = r[0]?.statusCode === 200 ? a : b;
  const userId = (await ok(leader, '/auth/me')).user.userId;
  await ok(s.teacher, url, { action: 'LEADER', groupId, userId });
  await ok(leader, url, { action: 'CONFIGURE', rules }, 403);
  await ok(leader, url, { action: 'RENAME', groupId, name: 'New team' }, 403);
  await ok(s.teacher, url, { action: 'RENAME', groupId, name: 'New team' });
  expect((await ok(leader, url)).teams[0]).toMatchObject({
    name: 'New team',
    id: groupId,
    leaderId: userId,
  });
  expect(
    (await fixture.db.spaceMember.findFirstOrThrow({ where: { groupId, userId } })).groupName,
  ).toBe('New team');
  await ok(
    leader,
    course + '/members/' + userId + '/allowance',
    { action: 'GRANT', points: 10, reason: 'No' },
    403,
  );
  await ok(s.teacher, url, { action: 'CONFIGURE', rules: { ...rules, locked: true } });
  await ok(leader, url, { action: 'LEAVE' }, 409);
  await ok(s.teacher, url, { action: 'DISSOLVE', groupId });
  await ok(s.teacher, url, { action: 'AUTO', size: 1 });
  const groups = await ok(s.teacher, url);
  expect(groups.teams.map((x: { size: number }) => x.size)).toEqual([1, 1]);
  expect(await count()).toBe(before);
}, 40000);

it('preserves a verified identifier, account, roster and previous review through an audited correction and reactivation', async () => {
  const { db } = fixture,
    a = await register('verified@campus.test'),
    n = 'R2605',
    one = await space();
  await ok(a, identity, { studentNumber: n, name: 'Rei' });
  await ok(s.teacher, one + '/roster/import', { csv: n + ',Rei' });
  const claim = (await ok(s.teacher, '/identity-claims')).find(
    (r: { studentNumber: string }) => r.studentNumber === n,
  );
  await ok(s.teacher, '/identity-claims/' + claim.id + '/decide', {
    reason: 'Confirmed in class',
    approve: true,
  });
  const { userId } = (await ok(a, '/auth/me')).user;
  expect(await ok(s.admin, '/accounts')).toContainEqual({
    id: userId,
    account: n,
    role: 'STUDENT',
    displayName: 'Rei',
    status: 'ACTIVE',
    provisioned: true,
    verified: true,
  });
  const path = '/accounts/' + userId + '/student-name',
    change = { previous: 'Rei', name: 'Ray', reason: 'Official record checked' };
  await ok(s.teacher, path, change, 403);
  await ok(a, path, change, 403);
  const corrected = await ok(s.admin, path, change);
  await ok(s.admin, path, change, 409);
  expect((await ok(a, identity)).name).toBe('Ray');
  expect((await ok(s.teacher, one + '/admission')).roster[0].name).toBe('Ray');
  expect((await db.identityClaim.findUniqueOrThrow({ where: { id: claim.id } })).status).toBe(
    'SUPERSEDED',
  );
  expect(
    await db.auditLog.count({
      where: { action: 'STUDENT_NAME_CORRECTED', resourceId: corrected.id },
    }),
  ).toBe(1);
  for (const disabled of [true, false])
    await ok(s.admin, '/accounts/' + userId + '/status', { disabled, reason: 'School check' });
  await ok(a, '/auth/me', undefined, 401);
  const login = await ok(null, '/auth/login', { account: 'verified@campus.test', password });
  expect(login.user).toMatchObject({ userId, account: n, displayName: 'Ray' });
  expect(await db.memberWallet.count({ where: { userId } })).toBe(1);
});

it('limits a mobile invite to its verified recipient and target project without an academic ID', async () => {
  const project = await space('PROJECT'),
    course = await space(),
    phone = '13980001234';
  const invitation = await invite(project, 'TARGET', { phone });
  expect(JSON.stringify(await ok(s.teacher, project + '/admission'))).not.toContain(phone);
  const rejected = await invite(project, 'TARGET', { phone: '13980001235' });
  const a = await register(phone),
    b = await register('13980001235');
  const offers = '/student/project-offers';
  expect((await ok(a, offers)).map((o: { code: string }) => o.code)).toEqual([invitation.code]);
  await ok(b, mine + '/respond', { code: invitation.code, accept: true, name: 'Kai' }, 403);
  await ok(a, project, undefined, 403);
  expect((await ok(b, mine + '/respond', { code: rejected.code, accept: false })).status).toBe(
    'REJECTED',
  );
  await ok(b, project, undefined, 403);
  await ok(a, mine + '/respond', { code: invitation.code, accept: true, name: 'Kai' });
  expect(await ok(a, identity)).toMatchObject({
    status: 'VERIFIED',
    studentNumber: null,
    name: 'Kai',
  });
  expect((await ok(a, project)).myLimitPoints).toBe('0');
  const open = await invite(course, 'OPEN');
  await ok(a, mine + '/respond', { code: open.code, accept: true }, 403);
  await ok(a, course, undefined, 403);
  await ok(a, mine + '/respond', { code: invitation.code, accept: true, name: 'Kai' }, 409);
  await ok(a, project + '/exit', {});
  await ok(a, project, undefined, 403);
  await invariant(fixture.db, s);
}, 40000);
