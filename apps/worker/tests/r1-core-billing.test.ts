import { randomUUID } from 'node:crypto';
import { it, expect, vi, afterEach, beforeEach } from 'vitest';
import { VolcengineArkAdapter } from '../../api/src/adapters/ai-gateway/ark.js';
import { harness, steps, invariant, type Harness } from './fixture.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
}, 30_000);

it('isolates one student in two spaces with a shared key, duplicate callbacks, three settlements out of four and concurrent cancellation', async () => {
  const step = steps[0]!;
  const project = await h.order({ budget: 52, steps: [step, step, step, step] });
  const { student, tenantId, s } = project;
  const { id: spaceId } = await h.api(s.teacher, '/spaces', {
    semesterId: s.semesterId,
    type: 'COURSE',
    name: 'Separate course',
  });
  const path = '/spaces/' + spaceId;
  await h.api(s.admin, path + '/allocations', { points: 13, reason: 'R1 course' });
  await h.api(s.teacher, path + '/roster/import', {
    rows: [{ studentNumber: student.account, name: student.displayName }],
  });
  await h.api(s.teacher, path + '/members/' + student.userId + '/allowance', {
    action: 'GRANT',
    points: 13,
    reason: 'R1 student',
  });
  const { id: assignmentId } = await h.api(s.teacher, path + '/assignments', {
    title: 'Study',
    isClassroomMode: true,
    allowedModelIds: [step.modelId],
    billingUnit: 'PER_STEP',
  });
  const key = (await h.parentRun(project.runId)).idempotencyKey;
  const submit = () =>
    h.api(
      student,
      '/workflows/runs',
      { spaceId, assignmentId, steps: [step], prompt: 'classroom' },
      202,
      key,
    );
  const [course, replay] = await Promise.all([submit(), submit()]);
  expect(course).toEqual(replay);
  expect(course.runId).not.toBe(project.runId);
  const node = await h.db.nodeRun.findFirstOrThrow({ where: { workflowRunId: course.runId } });
  const balance = async (id: string) =>
    h.db.memberWallet.findUniqueOrThrow({
      where: { tenantId_spaceId_userId: { tenantId, spaceId: id, userId: student.userId } },
    });
  const checkSlot = () =>
    h.db.userConcurrencyLock.findUniqueOrThrow({
      where: { tenantId_userId: { tenantId, userId: student.userId } },
    });
  expect((await checkSlot()).inFlight).toBe(2);
  expect((await balance(spaceId)).availablePoints).toBe(0n);
  expect((await h.parentRun(project.runId)).frozenPoints).toBe(52);
  const first = h.makeConsumer(),
    second = h.makeConsumer();
  const execute = (id: string) => first.execute(tenantId, id);
  const classroom = () => second.execute(tenantId, node.id);
  expect(await Promise.all([execute(project.first.id), classroom()])).toEqual([true, true]);
  const old = await h.node(project.first.id);
  const event = randomUUID();
  const callback = () => h.callback(old, 'SUCCEEDED', event);
  const receipts = await Promise.all([callback(), callback()]);
  expect(receipts[0]).toEqual(receipts[1]);
  const cancel = () => h.api(student, '/workflows/runs/' + course.runId + '/cancel', {});
  await Promise.all([cancel(), cancel()]);
  expect(await Promise.all([execute(project.first.id), classroom()])).toEqual([true, true]);
  expect(await callback()).toEqual(receipts[0]);
  expect(await h.entries(course.runId)).toMatchObject([
    { spaceId, deltaPoints: 13, eventType: 'RELEASED' },
  ]);
  expect(await balance(spaceId)).toMatchObject({ settledPoints: 0n, availablePoints: 13n });
  expect((await checkSlot()).inFlight).toBe(1);
  for (const n of project.nodes.slice(1, 3)) {
    expect(await execute(n.id)).toBe(true);
    expect(await execute(n.id)).toBe(true);
  }
  const last = project.nodes.at(-1)!;
  expect(await execute(last.id)).toBe(true);
  vi.spyOn(h.provider, 'pollTask').mockImplementationOnce(async (upstreamTaskId) => ({
    upstreamTaskId,
    status: 'FAILED',
    actualPoints: 0,
    errorCode: 'UPSTREAM_FAILED',
  }));
  expect(await execute(last.id)).toBe(true);
  expect(await h.parentRun(project.runId)).toMatchObject({
    status: 'PARTIAL_SUCCEEDED',
    settledPoints: 39,
    releasedPoints: 13,
    frozenPoints: 0,
  });
  expect(await h.entries(project.runId)).toMatchObject(
    ['SETTLED', 'SETTLED', 'SETTLED', 'RELEASED'].map((eventType) => ({
      eventType,
      spaceId: project.spaceId,
      deltaPoints: 13,
      targetStudent: student.userId,
    })),
  );
  const assets = await h.db.assetObject.findMany({ where: { tenantId } });
  expect(assets).toHaveLength(3);
  for (const a of assets) {
    expect(a.objectKey.startsWith(tenantId + '/' + project.runId + '/')).toBe(true);
    expect((await h.content(student, a.id)).status).toBe(200);
  }
  expect(await balance(project.spaceId)).toMatchObject({
    settledPoints: 39n,
    personalLimitPoints: 52n,
  });
  expect(await balance(spaceId)).toMatchObject({ settledPoints: 0n, availablePoints: 13n });
  expect((await checkSlot()).inFlight).toBe(0);
  expect(await h.db.providerCallbackLog.count({ where: { tenantId } })).toBe(1);
  await invariant(h.db, s);
}, 30_000);

it('holds all four units of a single disputed order when three were reported delivered, without inventing a refund', async () => {
  const r = await h.order({ steps: [{ ...steps[0]!, quantity: 4 }] });
  const submit = h.provider.submit.bind(h.provider);
  vi.spyOn(h.provider, 'submit').mockImplementationOnce((req) =>
    submit({ ...req, faultMode: 'partial_failure' }),
  );
  const run = () => h.makeConsumer().execute(r.tenantId, r.first.id);
  await run();
  await run();
  const node = await h.node(r.first.id);
  const receipt = await h.provider.pollTask(node.upstreamTaskId!);
  expect(receipt).toMatchObject({
    status: 'FAILED',
    actualPoints: 39,
    errorCode: 'PARTIAL_FAILURE',
  });
  expect(receipt.deliveredUnits).toHaveLength(3);
  expect(receipt.failedUnits).toHaveLength(1);
  await run();
  expect(await h.parentRun(r.runId)).toMatchObject({
    status: 'UNKNOWN_TIMEOUT',
    accountingFinalized: false,
    frozenPoints: 52,
    releasedPoints: 0,
    settledPoints: 0,
  });
  expect(
    await h.db.reconciliationAlert.findMany({ where: { tenantId: r.tenantId } }),
  ).toMatchObject([{ reason: 'DISPUTED_PROVIDER_CHARGE', nodeRunId: node.id, resolvedAt: null }]);
  expect(await h.entries(r.runId)).toEqual([]);
  expect(await h.db.assetObject.count({ where: { tenantId: r.tenantId } })).toBe(0);
  await invariant(h.db, r.s);
}, 20_000);

it('rejects duplicate delivered identities and invalid invoice amounts before storing bytes', async () => {
  const r = await h.order({ steps: [steps[1]!] });
  const run = () => h.makeConsumer().execute(r.tenantId, r.first.id);
  await run();
  const n = await h.node(r.first.id);
  const original = await h.provider.pollTask(n.upstreamTaskId!);
  expect(original.deliveredUnits).toHaveLength(2);
  const first = original.deliveredUnits![0]!;
  vi.spyOn(h.provider, 'pollTask')
    .mockResolvedValueOnce({ ...original, deliveredUnits: [first, first] })
    .mockResolvedValueOnce({ ...original, actualPoints: -1 });
  for (let i = 0; i < 2; i++) {
    await run();
    expect(await h.parentRun(r.runId)).toMatchObject({
      status: 'UNKNOWN_TIMEOUT',
      frozenPoints: 26,
    });
    expect(await h.entries(r.runId)).toEqual([]);
  }
  await run();
  expect(await h.entries(r.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 26 }]);
  expect(await h.db.assetObject.count({ where: { tenantId: r.tenantId } })).toBe(2);
  await invariant(h.db, r.s);
}, 20_000);

it('retries a definite 429, retains ambiguous POST, binds a signed callback and recovers by GET only', async () => {
  const r = await h.order({ steps: [steps[2]!] });
  const previous = await h.parentRun(r.runId);
  const snapshot = JSON.parse(JSON.stringify(previous.intentSnapshot));
  Object.assign(snapshot.steps[0], { resolution: '720p', durationSeconds: 5 });
  await h.db.workflowRun.update({ where: { id: r.runId }, data: { intentSnapshot: snapshot } });
  const env = { VOLC_ARK_API_KEY: 'synthetic-only', VOLC_ARK_BASE_URL: 'https://ark.example.test' };
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        id: 'recovered-video',
        status: 'succeeded',
        content: { video_url: 'data:video/mp4;base64,dmlkZW8=' },
      }),
    );
  const run = () =>
    h.makeConsumer(new VolcengineArkAdapter(env, transport)).execute(r.tenantId, r.first.id);
  await run();
  expect(await h.node(r.first.id)).toMatchObject({ status: 'RETRY_WAIT', retryUnsubmitted: true });
  await run();
  const ambiguous = await h.node(r.first.id);
  expect(ambiguous).toMatchObject({
    status: 'UNKNOWN_TIMEOUT',
    upstreamTaskId: null,
    frozenPoints: 248,
  });
  await run();
  expect(transport).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body))).toMatchObject({
    resolution: '720p',
    duration: 5,
  });
  expect(await h.entries(r.runId)).toEqual([]);
  await h.callback(ambiguous, 'SUCCEEDED', randomUUID(), { upstreamTaskId: 'recovered-video' });
  await run();
  expect(transport.mock.calls.map(([, init]) => init!.method)).toEqual(['POST', 'POST', 'GET']);
  expect(await h.entries(r.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 248 }]);
  expect(
    await h.db.reconciliationAlert.count({ where: { tenantId: r.tenantId, resolvedAt: null } }),
  ).toBe(0);
}, 20_000);

it('stops active provider retries at the deadline while retaining the original hold', async () => {
  const r = await h.order();
  await h.db.workflowRun.update({
    where: { id: r.runId },
    data: { enqueuedAt: new Date(Date.now() - 25 * 3600000) },
  });
  await h.makeConsumer().execute(r.tenantId, r.first.id);
  expect(await h.node(r.first.id)).toMatchObject({
    status: 'UNKNOWN_TIMEOUT',
    nextRetryAt: null,
    frozenPoints: 13,
  });
  expect(
    await h.db.reconciliationAlert.findMany({ where: { tenantId: r.tenantId } }),
  ).toMatchObject([{ reason: 'PROVIDER_DEADLINE_EXCEEDED' }]);
  expect(await h.entries(r.runId)).toEqual([]);
}, 20_000);
