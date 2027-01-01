import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, it, expect } from 'vitest';
import { buildApp } from '../src/app.js';
import { LocalStorageAdapter } from '../src/adapters/storage/local.js';
import { finalizeNode } from '../src/modules/workflow/finalize.js';
import { createTestDatabase } from './database.js';
import {
  school,
  space,
  steps,
  submit,
  json,
  request,
  testPort,
  invariant,
  type Person,
} from './ledger-fixture.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string, storage: LocalStorageAdapter;
beforeAll(async () => {
  database = await createTestDatabase('wp3');
  directory = await mkdtemp(join(tmpdir(), 'r1-appeals-'));
  storage = new LocalStorageAdapter({ root: directory });
  app = await buildApp({ db: database.db, storageAdapter: storage });
  await app.listen({ host: '127.0.0.1', port: testPort });
}, 120000);
afterAll(async () => {
  await app?.close();
  await database?.dispose();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 30000);

const tickets = '/appeals';
const open = (actor: Person, runId: string, reason: string, status = 200) =>
  json(request(actor, tickets, { runId, reason }), status);
const accept = (actor: Person, id: string, status = 200) =>
  json(request(actor, tickets + '/' + id + '/accept', {}), status);
const resolve = (actor: Person, id: string, result: string, status = 200) =>
  json(request(actor, tickets + '/' + id + '/resolve', { result }), status);
it('isolates private appeals from classmates, other schools, operators and teaching staff, even with a valid ops ticket', async () => {
  const { db } = database;
  const s = await school(db, 'APPEAL-A'),
    other = await school(db, 'APPEAL-B');
  const student = s.students[0]!,
    peer = s.students[1]!;
  const ops = await s.person('operator', 'PLATFORM_OPS');
  const ta = await s.person('assistant', 'TA');
  const project = await space(db, s, 'PROJECT', 100);
  const { runId } = await json(
    submit(student, { ...project.input, steps: [steps[0]!] }, randomUUID()),
    202,
  );
  await json(request(student, '/workflows/runs/' + runId + '/cancel', {}));
  await db.opsTicket.create({
    data: {
      tenantId: s.tenantId,
      operatorId: ops.userId,
      targetTaskId: runId,
      reason: 'Fault check',
    },
  });
  const reason = 'private synthetic report';
  const before = await db.walletLedgerEntry.count({ where: { tenantId: s.tenantId } });
  const [first, second] = await Promise.all([
    open(student, runId, reason),
    open(student, runId, reason),
  ]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({
    runId,
    spaceId: project.spaceId,
    reason,
    status: 'OPEN',
    result: null,
    runStatus: 'CANCELLED',
    frozenPoints: 0,
    releasedPoints: 13,
    feeNodeIds: [],
  });
  const { id } = first;
  expect((await open(student, runId, 'modified', 409)).code).toBe('APPEAL_EXISTS');
  for (const actor of [ops, s.teacher, ta, peer, other.admin, s.admin])
    await open(actor, runId, reason, 403);
  for (const actor of [ops, s.teacher, ta]) await json(request(actor, tickets), 403);
  for (const actor of [ops, s.teacher, ta, student, other.admin]) {
    await accept(actor, id, 403);
    await resolve(actor, id, 'denied', 403);
  }
  for (const actor of [peer, other.admin]) expect(await json(request(actor, tickets))).toEqual([]);
  expect(await json(request(student, tickets + '?spaceId=other'))).toEqual([]);
  expect(await json(request(s.admin, tickets + '?spaceId=' + project.spaceId))).toEqual([first]);
  await json(request(student, tickets + '?tenantId=' + other.tenantId), 400);
  await json(request(student, tickets, { runId, reason, refund: 13 }), 400);
  await json(request(student, tickets, { runId, reason: ' ' }), 400);
  expect((await resolve(s.admin, id, 'too soon', 409)).code).toBe('APPEAL_NOT_ACCEPTED');
  const received = await Promise.all([accept(s.admin, id), accept(s.admin, id)]);
  expect(received[0]).toEqual(received[1]);
  expect(received[0].status).toBe('ACCEPTED');
  const result = 'Order cancelled before provider submission';
  const [closed, replay] = await Promise.all([
    resolve(s.admin, id, result),
    resolve(s.admin, id, result),
  ]);
  expect(closed).toEqual(replay);
  expect(closed).toMatchObject({ status: 'RESOLVED', result });
  expect(await accept(s.admin, id)).toEqual(closed);
  expect(await open(student, runId, reason)).toEqual(closed);
  expect(await json(request(student, tickets))).toEqual([closed]);
  expect((await resolve(s.admin, id, 'different decision', 409)).code).toBe('APPEAL_RESOLVED');
  expect(await db.walletLedgerEntry.count({ where: { tenantId: s.tenantId } })).toBe(before);
  expect(await db.billingAppeal.count({ where: { tenantId: s.tenantId } })).toBe(1);
  const audit = await db.auditLog.findMany({
    where: { tenantId: s.tenantId, resourceId: id },
    orderBy: { id: 'asc' },
    select: { action: true, reason: true },
  });
  expect(audit.map((a) => a.action)).toEqual([
    'APPEAL_OPENED',
    'APPEAL_ACCEPTED',
    'APPEAL_RESOLVED',
  ]);
  expect(audit.every((row) => !row.reason)).toBe(true);
  await invariant(db, s);
}, 30000);

it('requires the existing funded fee approval before resolution and posts no second charge or refund', async () => {
  const { db } = database;
  const s = await school(db, 'APPEAL-FEE', 1),
    student = s.students[0]!;
  const course = await space(db, s, 'COURSE', 40);
  const grant = (points: number) =>
    json(
      request(s.teacher, course.path + '/members/' + student.userId + '/allowance', {
        action: 'GRANT',
        points,
        reason: 'Teaching credit',
      }),
    );
  await grant(13);
  const { runId } = await json(
    submit(student, { ...course.input, steps: [steps[0]!] }, randomUUID()),
    202,
  );
  const { id: nodeId } = await db.nodeRun.findFirstOrThrow({ where: { workflowRunId: runId } });
  const tenantId = s.tenantId;
  const key = [tenantId, runId, nodeId, 'private-file'].join('/');
  const bytes = Buffer.from('synthetic test object'),
    sha256 = createHash('sha256').update(bytes).digest('hex');
  const contentType = 'application/octet-stream';
  await storage.upload({ key, body: bytes, contentType });
  await db.assetObject.create({
    data: {
      tenantId,
      nodeRunId: nodeId,
      objectKey: key,
      byteLength: bytes.length,
      sha256,
      contentType,
    },
  });
  await db.nodeRun.update({
    where: { id: nodeId },
    data: {
      status: 'TRANSFERRING',
      plannedObjectKey: key,
      sourceSha256: sha256,
      sourceByteLength: bytes.length,
    },
  });
  const claim = await db.$transaction((tx) =>
    finalizeNode(tx, {
      tenantId,
      runId,
      nodeId,
      evidence: 'VERIFIED_DELIVERY',
      actualPoints: 20,
      traceId: 'synthetic-claim',
    }),
  );
  expect(claim.disposition).toBe('FEE_RECONCILIATION_REQUIRED');
  const report = await open(student, runId, 'Request review');
  expect(report).toMatchObject({ feeReview: true, feeNodeIds: [], frozenPoints: 13 });
  const accepted = await accept(s.admin, report.id);
  expect(accepted).toMatchObject({ feeReview: true, feeNodeIds: [nodeId], status: 'ACCEPTED' });
  expect(JSON.stringify(accepted)).not.toContain('private-file');
  const close = (status = 200) =>
    resolve(s.admin, report.id, 'Confirmed corrected provider invoice', status);
  expect((await close(409)).code).toBe('FEE_REVIEW_PENDING');
  const approve = (status = 200) =>
    json(
      request(s.admin, '/workflows/runs/' + runId + '/nodes/' + nodeId + '/fee-approval', {
        reason: 'Reconciled',
        approver: 'School finance',
      }),
      status,
    );
  await approve(409);
  await grant(7);
  await approve();
  await approve();
  const completed = await close();
  expect(completed).toMatchObject({
    status: 'RESOLVED',
    feeReview: false,
    feeNodeIds: [],
    frozenPoints: 0,
    settledPoints: 20,
    releasedPoints: 0,
  });
  expect(await close()).toEqual(completed);
  expect(await json(request(student, tickets))).toEqual([completed]);
  expect(
    await db.walletLedgerEntry.count({
      where: { taskId: runId, eventType: 'SETTLED', deltaPoints: 20 },
    }),
  ).toBe(1);
  expect(
    await db.walletLedgerEntry.count({ where: { taskId: runId, eventType: 'RELEASED' } }),
  ).toBe(0);
  await invariant(db, s);
}, 30000);
