import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { finalizeNode } from '@campus-ai/api/worker';
import { admitRun } from '../../api/src/modules/workflow/admission.js';
import { harness, invariant, latch, race, steps, type Harness, type Order } from './fixture.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
}, 30_000);
async function partial() {
  const r = await h.order({ steps });
  const submit = h.provider.submit.bind(h.provider);
  const injected = vi
    .spyOn(h.provider, 'submit')
    .mockImplementation((req) =>
      submit(req.modelId === steps[2]!.modelId ? { ...req, faultMode: 'partial_failure' } : req),
    );
  await h.finish(r.runId);
  expect(injected).toHaveBeenCalledTimes(3);
  injected.mockRestore();
  expect(await h.parentRun(r.runId)).toMatchObject({
    status: 'PARTIAL_SUCCEEDED',
    accountingFinalized: true,
    frozenPoints: 0,
    settledPoints: 39,
    releasedPoints: 248,
  });
  return r;
}
const slot = async (r: Order) =>
  (
    await h.db.userConcurrencyLock.findUniqueOrThrow({
      where: {
        tenantId_userId: { tenantId: r.tenantId, userId: r.student.userId },
      },
    })
  ).inFlight;

it('checks both fee-review objects and rejects a completed read from before a new evidence version', async () => {
  const r = await h.order({ budget: 26, steps: [steps[1]!] });
  const poll = h.provider.pollTask.bind(h.provider);
  vi.spyOn(h.provider, 'pollTask').mockImplementation(async (id) => {
    const result = await poll(id);
    return result.status === 'SUCCEEDED' ? { ...result, actualPoints: 33 } : result;
  });
  await h.tick();
  await h.tick();
  const original = await h.node(r.first.id);
  expect(original.settlementSubstatus).toBe('FEE_RECONCILIATION_REQUIRED');
  const assets = await h.db.assetObject.findMany({
    where: { nodeRunId: original.id },
    orderBy: { objectKey: 'asc' },
  });
  expect(assets).toHaveLength(2);
  await h.api(r.s.admin, '/spaces/' + r.spaceId + '/allocations', { points: 7, reason: 'Invoice' });
  await h.api(r.s.teacher, '/spaces/' + r.spaceId + '/members/' + r.student.userId + '/allowance', {
    action: 'SET_LIMIT',
    points: 33,
    reason: 'Invoice',
  });
  const path = '/workflows/runs/' + r.runId + '/nodes/' + original.id + '/fee-approval';
  const approve = (status: number) =>
    h.api(r.s.admin, path, { approver: 'Finance', reason: 'Invoice' }, status);
  const second = assets[1]!;
  const bytes = await h.storage.download(second.objectKey);
  await h.storage.delete(second.objectKey);
  await approve(409);
  expect(await h.entries(r.runId)).toEqual([]);
  expect(await h.storage.verifyObject(assets[0]!.objectKey)).toMatchObject({
    sha256: assets[0]!.sha256,
    readable: true,
  });
  await h.storage.upload({ key: second.objectKey, contentType: second.contentType, body: bytes });

  const read = h.storage.verifyObject.bind(h.storage);
  const entered = latch(),
    resume = latch();
  let waiting = true;
  vi.spyOn(h.storage, 'verifyObject').mockImplementation(async (key) => {
    const proof = await read(key);
    if (waiting && key === second.objectKey) {
      waiting = false;
      entered.open();
      await resume.wait;
    }
    return proof;
  });
  const approval = approve(409);
  try {
    await entered.wait;
    await h.callback(original, 'FAILED');
    await h.expireWorker(original.id);
    expect(await h.makeConsumer().execute(r.tenantId, original.id)).toBe(true);
    expect(await h.node(original.id)).toMatchObject({
      conflictDetected: false,
      evidenceVersion: original.evidenceVersion + 1,
      settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
      frozenPoints: 26,
    });
  } finally {
    resume.open();
  }
  await approval;
  expect(await h.entries(r.runId)).toEqual([]);
  await approve(200);
  expect(await h.entries(r.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 33 }),
  ]);
}, 20_000);

async function studentContent(r: Order, asset: { id: string; sha256: string }, status: number) {
  const response = await h.content(r.student, asset.id);
  expect(response.status).toBe(status);
  if (status === 200) {
    expect(response.bytes.byteLength).toBeGreaterThan(0);
    expect(createHash('sha256').update(response.bytes).digest('hex')).toBe(asset.sha256);
  }
}

it('T-W1 · independent readable concept and two material assets, 39 settled and only the video 248 released', async () => {
  const r = await partial();
  expect(
    (
      await h.db.nodeRun.findMany({
        where: { workflowRunId: r.runId },
        orderBy: { stepIndex: 'asc' },
      })
    ).map((n) => n.status),
  ).toEqual(['SUCCEEDED', 'SUCCEEDED', 'FAILED']);
  for (const [i, n] of r.nodes.entries()) {
    const assets = await h.db.assetObject.findMany({ where: { nodeRunId: n.id } });
    expect(assets).toHaveLength([1, 2, 0][i]!);
    expect(new Set(assets.map((a) => a.objectKey)).size).toBe(assets.length);
    for (const a of assets) {
      await studentContent(r, a, 200);
      const bytes = await h.storage.download(a.objectKey);
      expect(bytes.byteLength).toBeGreaterThan(0);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(a.sha256);
    }
  }
  expect((await h.entries(r.runId)).map((e) => [e.eventType, e.deltaPoints])).toEqual([
    ['SETTLED', 13],
    ['SETTLED', 26],
    ['RELEASED', 248],
  ]);
  await invariant(h.db, r.s);
}, 20_000);

it('serves only the successful final WHOLE_ORDER node and retains its private intermediate objects after success or refund', async () => {
  for (const succeed of [true, false]) {
    const r = await h.order({ steps, billing: 'WHOLE_ORDER' });
    for (const n of r.nodes.slice(0, 2)) {
      await h.tick();
      await h.tick();
      expect((await h.node(n.id)).status).toBe('DELIVERED_PENDING_FINAL');
    }
    const intermediate = await h.db.assetObject.findMany({ where: { tenantId: r.tenantId } });
    expect(intermediate).toHaveLength(3);
    expect(await h.parentRun(r.runId)).toMatchObject({ frozenPoints: 287, settledPoints: 0 });
    for (const asset of intermediate) await studentContent(r, asset, 403);
    if (!succeed) {
      const submit = h.provider.submit.bind(h.provider);
      vi.spyOn(h.provider, 'submit').mockImplementationOnce((req) =>
        submit({ ...req, faultMode: 'partial_failure' }),
      );
    }
    await h.finish(r.runId);
    expect(await h.entries(r.runId)).toEqual([
      expect.objectContaining({
        eventType: succeed ? 'SETTLED' : 'RELEASED',
        deltaPoints: 287,
      }),
    ]);
    for (const asset of intermediate) {
      expect(await h.storage.verifyObject(asset.objectKey)).toMatchObject({
        readable: true,
        sha256: asset.sha256,
      });
      await studentContent(r, asset, 403);
    }
    const finals = await h.db.assetObject.findMany({ where: { nodeRunId: r.nodes[2]!.id } });
    expect(finals).toHaveLength(succeed ? 1 : 0);
    for (const asset of finals) await studentContent(r, asset, 200);
  }
}, 30_000);

it('T-W2 · two PG requests compete to resume, one 248 hold and one slot, old callback cannot charge the new attempt', async () => {
  const r = await partial();
  expect(await slot(r)).toBe(0);
  const old = await h.node(r.nodes[2]!.id);
  const { outcomes, connections } = await race(
    h.db,
    ['resume-A', 'resume-B'].map(
      (key) => (tx) =>
        admitRun(tx, r.student, { kind: 'rerun', spaceId: r.spaceId, runId: r.runId }, key, key),
    ),
    r.s.semesterId,
  );
  expect(connections).toBe(2);
  expect(outcomes.filter((v) => v.ok)).toHaveLength(1);
  expect(outcomes.filter((v) => !v.ok)).toEqual([{ ok: false, code: 'RUN_NOT_RETRYABLE' }]);
  expect(await slot(r)).toBe(1);
  const fresh = await h.db.nodeRun.findFirstOrThrow({
    where: { workflowRunId: r.runId, stepIndex: 2, isActiveAttempt: true },
  });
  expect(fresh.id).not.toBe(old.id);
  await expect(
    h.db.nodeRun.create({
      data: { tenantId: r.tenantId, workflowRunId: r.runId, stepIndex: 2, modelId: fresh.modelId },
    }),
  ).rejects.toMatchObject({ code: 'P2002' });
  expect((await h.node(old.id)).isActiveAttempt).toBe(false);
  const freezes = await h.db.walletLedgerEntry.findMany({
    where: { taskId: r.runId, eventType: 'FROZEN' },
    orderBy: { id: 'asc' },
  });
  expect(freezes.map((e) => e.deltaPoints)).toEqual([287, 248]);
  await h.callback(old, 'SUCCEEDED');
  const oldEvent = await h.db.transactionalOutbox.findFirstOrThrow({
    where: { tenantId: r.tenantId, eventType: 'PROVIDER_CALLBACK_RECEIVED' },
  });
  expect(await h.makeConsumer().consume(oldEvent.id)).toBe(false);
  expect(await h.parentRun(r.runId)).toMatchObject({ frozenPoints: 248, settledPoints: 39 });
  await h.finish(r.runId);
  expect(await h.parentRun(r.runId)).toMatchObject({
    status: 'SUCCEEDED',
    settledPoints: 287,
    releasedPoints: 248,
    frozenPoints: 0,
  });
  expect(await h.entries(r.runId)).toHaveLength(4);
  expect(await slot(r)).toBe(0);
  await invariant(h.db, r.s);
}, 20_000);

it('T-W3 · whole-order holds until final delivery, cross-node failure versus cancellation, first-step cascade refunds all 287', async () => {
  const r = await h.order({ steps, billing: 'WHOLE_ORDER' });
  for (const n of r.nodes.slice(0, 2)) {
    await h.tick();
    await h.tick();
    expect(await h.node(n.id)).toMatchObject({
      status: 'DELIVERED_PENDING_FINAL',
      settledPoints: 0,
    });
    expect(await h.parentRun(r.runId)).toMatchObject({
      accountingFinalized: false,
      frozenPoints: 287,
      settledPoints: 0,
    });
    expect(await h.entries(r.runId)).toHaveLength(0);
  }
  await h.finish(r.runId);
  expect(await h.entries(r.runId)).toEqual([
    expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 287 }),
  ]);
  expect(await h.parentRun(r.runId)).toMatchObject({
    status: 'SUCCEEDED',
    accountingFinalized: true,
    settledPoints: 287,
    frozenPoints: 0,
  });

  const contested = await h.order({ steps, billing: 'WHOLE_ORDER' });
  await h.tick();
  const proofs = ['CONFIRMED_FAILURE', 'CONFIRMED_CANCEL'] as const;
  const { outcomes, connections } = await race(
    h.db,
    proofs.map(
      (evidence, i) => (tx) =>
        finalizeNode(tx, {
          tenantId: contested.tenantId,
          runId: contested.runId,
          nodeId: contested.nodes[i]!.id,
          evidence,
          authoritative: true,
          traceId: 'whole-' + i,
        }),
    ),
    contested.s.semesterId,
  );
  expect(connections).toBe(2);
  expect(outcomes.map((o) => o.ok && o.value.posted).sort()).toEqual([0, 1]);
  const winner = outcomes.findIndex((o) => o.ok && o.value.posted === 1);
  expect(await h.parentRun(contested.runId)).toMatchObject({
    accountingFinalized: true,
    frozenPoints: 0,
    releasedPoints: 287,
    status: winner === 0 ? 'FAILED' : 'CANCELLED',
  });
  expect(await h.entries(contested.runId)).toEqual([
    expect.objectContaining({ eventType: 'RELEASED', deltaPoints: 287 }),
  ]);
  const disputed = await h.order({ steps, billing: 'WHOLE_ORDER' });
  await h.tick();
  await h.tick();
  const middle = await h.node(disputed.first.id);
  expect(middle.status).toBe('DELIVERED_PENDING_FINAL');
  await h.callback(middle, 'FAILED');
  expect(await h.node(middle.id)).toMatchObject({
    status: 'UNKNOWN_TIMEOUT',
    conflictDetected: true,
  });
  expect(await h.entries(disputed.runId)).toHaveLength(0);
  const disputedPoll = vi
    .spyOn(h.provider, 'pollTask')
    .mockResolvedValueOnce({ upstreamTaskId: middle.upstreamTaskId!, status: 'FAILED' });
  await h.finish(disputed.runId);
  expect(disputedPoll).toHaveBeenCalledTimes(1);
  expect(await h.parentRun(disputed.runId)).toMatchObject({
    status: 'FAILED',
    frozenPoints: 0,
    releasedPoints: 287,
  });
  expect(await h.entries(disputed.runId)).toEqual([
    expect.objectContaining({ eventType: 'RELEASED', deltaPoints: 287 }),
  ]);
  disputedPoll.mockRestore();

  const failed = await h.order({ steps });
  const submit = h.provider.submit.bind(h.provider);
  vi.spyOn(h.provider, 'submit').mockImplementationOnce((req) =>
    submit({ ...req, faultMode: 'partial_failure' }),
  );
  await h.finish(failed.runId);
  expect(await h.parentRun(failed.runId)).toMatchObject({
    status: 'FAILED',
    frozenPoints: 0,
    releasedPoints: 287,
  });
  const nodes = await h.db.nodeRun.findMany({
    where: { workflowRunId: failed.runId },
    orderBy: { stepIndex: 'asc' },
  });
  expect(nodes.map((n) => [n.status, n.releasedPoints, n.logicalAttempt])).toEqual([
    ['FAILED', 13, 1],
    ['CANCELLED', 26, 0],
    ['CANCELLED', 248, 0],
  ]);
  const releases = await h.entries(failed.runId);
  expect(releases).toHaveLength(3);
  expect(releases.map((e) => [e.nodeRunId, e.deltaPoints])).toEqual(
    expect.arrayContaining(nodes.map((n) => [n.id, n.releasedPoints])),
  );
  await invariant(h.db, failed.s);
}, 25_000);

it('T-W4 · closed assignment and insufficient resume allowance, funded school approval resolves exactly one durable fee claim', async () => {
  const r = await partial();
  const assets = () =>
    h.db.assetObject.findMany({ where: { tenantId: r.tenantId }, orderBy: { objectKey: 'asc' } });
  const saved = await assets();
  expect(saved).toHaveLength(3);
  const rerun = () =>
    h.api(
      r.student,
      '/workflows/runs/' + r.runId + '/rerun',
      { spaceId: r.spaceId },
      409,
      'new-attempt',
    );
  await h.db.assignment.update({ where: { id: r.assignmentId }, data: { isOpen: false } });
  expect(await rerun()).toMatchObject({ code: 'ASSIGNMENT_CLOSED' });
  await h.db.assignment.update({ where: { id: r.assignmentId }, data: { isOpen: true } });
  await h.api(r.s.teacher, '/spaces/' + r.spaceId + '/members/' + r.student.userId + '/allowance', {
    action: 'SET_LIMIT',
    points: 286,
    reason: 'policy change',
  });
  expect(await rerun()).toMatchObject({ code: 'INSUFFICIENT_MEMBER_FUNDS' });
  expect(await assets()).toEqual(saved);
  expect(await slot(r)).toBe(0);
  expect((await h.parentRun(r.runId)).settledPoints).toBe(39);

  const fee = await h.order({ budget: 13 });
  const poll = h.provider.pollTask.bind(h.provider);
  vi.spyOn(h.provider, 'pollTask').mockImplementation(async (id) => {
    const result = await poll(id);
    return result.status === 'SUCCEEDED' ? { ...result, actualPoints: 20 } : result;
  });
  await h.tick();
  await h.tick();
  expect(await h.parentRun(fee.runId)).toMatchObject({
    settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
    frozenPoints: 13,
    settledPoints: 0,
  });
  expect((await h.node(fee.first.id)).settlementSubstatus).toBe('FEE_RECONCILIATION_REQUIRED');
  expect(await h.entries(fee.runId)).toHaveLength(0);
  expect(await h.makeConsumer().execute(fee.tenantId, fee.first.id)).toBe(false);
  const path = '/workflows/runs/' + fee.runId + '/nodes/' + fee.first.id + '/fee-approval';
  const evidence = { approver: 'Finance', reason: 'Provider invoice verified' };
  await h.api(fee.s.teacher, path, evidence, 403);
  await h.api(fee.s.admin, path, evidence, 409);
  await h.api(fee.s.admin, '/spaces/' + fee.spaceId + '/allocations', {
    points: 7,
    reason: 'Approved correction',
  });
  await h.api(
    fee.s.teacher,
    '/spaces/' + fee.spaceId + '/members/' + fee.student.userId + '/allowance',
    { action: 'SET_LIMIT', points: 20, reason: 'Approved correction' },
  );
  const asset = await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: fee.first.id } });
  const bytes = await h.storage.download(asset.objectKey);
  expect(bytes.length).toBeGreaterThan(1);
  const put = (body: Uint8Array) =>
    h.storage.upload({ key: asset.objectKey, contentType: asset.contentType, body });
  const rejected = async () => {
    const read = vi.spyOn(h.storage, 'verifyObject');
    await h.api(fee.s.admin, path, evidence, 409);
    expect(read).toHaveBeenCalledWith(asset.objectKey);
    read.mockRestore();
    expect(await h.parentRun(fee.runId)).toMatchObject({
      settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
      frozenPoints: 13,
      settledPoints: 0,
      releasedPoints: 0,
    });
    expect(await h.entries(fee.runId)).toEqual([]);
    expect(
      await h.db.walletLedgerEntry.count({
        where: { taskId: fee.runId, eventType: 'FEE_APPROVED' },
      }),
    ).toBe(0);
  };
  await h.storage.delete(asset.objectKey);
  await rejected();
  await put(bytes.subarray(1));
  await rejected();
  const changed = await put(Uint8Array.from(bytes, (b) => b ^ 0xff));
  expect(BigInt(changed.byteLength)).toBe(asset.byteLength);
  expect(changed.sha256).not.toBe(asset.sha256);
  await rejected();
  expect((await put(bytes)).sha256).toBe(asset.sha256);
  vi.spyOn(h.storage, 'verifyObject').mockRejectedValueOnce(new Error('Storage unavailable'));
  await rejected();
  await Promise.all([h.api(fee.s.admin, path, evidence), h.api(fee.s.admin, path, evidence)]);
  await h.api(fee.s.admin, path, evidence);
  expect(await h.parentRun(fee.runId)).toMatchObject({
    status: 'SUCCEEDED',
    settlementSubstatus: 'NORMAL',
    frozenPoints: 0,
    settledPoints: 20,
  });
  expect(
    (
      await h.db.walletLedgerEntry.findMany({
        where: { taskId: fee.runId },
        orderBy: { id: 'asc' },
      })
    ).map((e) => [e.eventType, e.deltaPoints]),
  ).toEqual([
    ['FROZEN', 13],
    ['FEE_REVIEW', 20],
    ['FEE_APPROVED', 0],
    ['SETTLED', 20],
    ['ADDITIONAL_HOLD', 7],
  ]);
  expect(await slot(fee)).toBe(0);
  await invariant(h.db, fee.s);
}, 25_000);
