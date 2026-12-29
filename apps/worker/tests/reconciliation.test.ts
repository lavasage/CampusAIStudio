import { randomUUID, createHash } from 'node:crypto';
import { claimNode, pinSource } from '@campus-ai/api/worker';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { patrol } from '../src/patrol.js';
import { reply, s3Fixture } from '../../api/src/adapters/storage/s3-test-fixture.js';
import { child, harness, latch, type Harness, type Order } from './fixture.js';

let h: Harness;
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
}, 30_000);
const scan = (r: Order) => patrol(h.db, r.tenantId, randomUUID(), h.makeConsumer());

it('holds an expired transfer across S3 GET 403 with successful HEAD, then registers the original bytes exactly once', async () => {
  const r = await h.order();
  const { storage, handle } = s3Fixture();
  let stored: Uint8Array | undefined;
  handle.mockImplementation(async (request) => {
    if (request.method === 'PUT') {
      stored = Buffer.from(request.body as Uint8Array);
      return reply(200);
    }
    if (!stored) return reply(404, '<Error><Code>NoSuchKey</Code></Error>');
    const headers = { 'content-length': String(stored.byteLength) };
    return reply(200, request.method === 'HEAD' ? '' : stored, headers);
  });
  const write = storage.upload.bind(storage);
  vi.spyOn(storage, 'upload').mockImplementationOnce(async (input) => {
    const uploaded = await write(input);
    expect(uploaded.sha256).toBe(input.metadata!['x-source-sha256']);
    throw new Error('Interrupted after verified PUT');
  });
  const consumer = h.makeConsumer(h.provider, storage);
  h.use(consumer);
  await h.tick();
  await h.tick();
  const n = await h.node(r.first.id);
  expect(n.sourceSha256).toBe(createHash('sha256').update(stored!).digest('hex'));
  expect(n.sourceByteLength).toBe(BigInt(stored!.byteLength));
  expect(handle.mock.calls.map(([req]) => req.method)).toEqual(['GET', 'PUT', 'GET']);
  await h.expireSource(n.id);
  await h.stale(r.runId);
  const inspect = () => patrol(h.db, r.tenantId, 's3-expiry', consumer);
  handle.mockClear().mockResolvedValueOnce(reply(403, '<Error><Code>AccessDenied</Code></Error>'));
  expect((await inspect()).checked).toBe(1);
  expect(handle.mock.calls.map(([req]) => req.method)).toEqual(['GET', 'HEAD']);
  await held(r, 'TRANSFERRING');
  expect(await h.db.assetObject.count({ where: { nodeRunId: n.id } })).toBe(0);
  expect(
    await h.db.reconciliationAlert.count({
      where: { nodeRunId: n.id, reason: { startsWith: 'DAMAGED_OBJECT' } },
    }),
  ).toBe(0);
  expect((await inspect()).checked).toBe(1);
  expect(handle.mock.calls.map(([req]) => req.method)).toEqual(['GET', 'HEAD', 'GET']);
  await closed(r, true);
  expect(await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: n.id } })).toMatchObject({
    objectKey: n.plannedObjectKey,
    sha256: n.sourceSha256,
    byteLength: n.sourceByteLength,
  });
  expect((await inspect()).checked).toBe(0);
}, 20_000);
async function closed(r: Order, success: boolean) {
  expect(await h.entries(r.runId)).toEqual([
    expect.objectContaining({ eventType: success ? 'SETTLED' : 'RELEASED', deltaPoints: 13 }),
  ]);
  expect(await h.parentRun(r.runId)).toMatchObject({
    accountingFinalized: true,
    settledPoints: success ? 13 : 0,
    releasedPoints: success ? 0 : 13,
    frozenPoints: 0,
  });
  expect(await h.db.assetObject.count({ where: { nodeRunId: r.first.id } })).toBe(success ? 1 : 0);
}
async function held(r: Order, status: string) {
  expect(await h.node(r.first.id)).toMatchObject({
    status,
    accountingFinalized: false,
    frozenPoints: 13,
  });
  expect(await h.parentRun(r.runId)).toMatchObject({
    frozenPoints: 13,
    settledPoints: 0,
    releasedPoints: 0,
  });
  expect(await h.entries(r.runId)).toHaveLength(0);
}
it('T-R1 · dropped callback, threshold boundary, concurrent 31-minute patrols and an empty replay after settlement', async () => {
  const r = await h.order();
  await h.tick();
  expect(await h.db.providerCallbackLog.count()).toBe(0);
  const gate = latch(),
    resume = latch();
  const poll = h.provider.pollTask.bind(h.provider);
  const calls = vi.spyOn(h.provider, 'pollTask');
  await h.db.workflowRun.update({
    where: { id: r.runId },
    data: { enqueuedAt: new Date(Date.now() - 29 * 60_000) },
  });
  expect(await scan(r)).toEqual({ acquired: true, checked: 0 });
  expect(calls).not.toHaveBeenCalled();
  calls.mockImplementationOnce(async (id) => {
    gate.open();
    await resume.wait;
    return poll(id);
  });
  await h.stale(r.runId);
  const first = scan(r);
  try {
    await gate.wait;
    expect(await scan(r)).toEqual({ acquired: false, checked: 0 });
    expect(await h.db.patrolLease.count({ where: { tenantId: r.tenantId } })).toBe(1);
    await held(r, 'RUNNING');
  } finally {
    resume.open();
  }
  expect(await first).toEqual({ acquired: true, checked: 1 });
  await closed(r, true);
  expect(await scan(r)).toEqual({ acquired: true, checked: 0 });
  expect(calls).toHaveBeenCalledOnce();
}, 20_000);

it('T-R2 · raw HMAC, atomic inbox rollback/restart, opposite callbacks in either order fence an already-running poll', async () => {
  for (const success of [true, false]) {
    const r = await h.order();
    await h.tick();
    await h.stale(r.runId);
    const n = await h.node(r.first.id);
    const firstStatus = success ? 'SUCCEEDED' : 'FAILED';
    const secondStatus = success ? 'FAILED' : 'SUCCEEDED';
    const eventId = randomUUID();
    await h.callback(n, firstStatus, eventId, {}, 'wrong-secret', 401);
    for (const changes of [
      { tenantId: 'wrong' },
      { logicalAttempt: 2 },
      { upstreamTaskId: 'wrong' },
    ])
      await h.callback(n, firstStatus, eventId, changes, h.secret, 403);
    expect(await h.db.providerCallbackLog.count({ where: { nodeRunId: n.id } })).toBe(0);
    await h.db.$executeRawUnsafe(
      "CREATE FUNCTION reject_handoff() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'handoff interrupted'; END $$",
    );
    await h.db.$executeRawUnsafe(
      'CREATE TRIGGER interrupt_handoff BEFORE INSERT ON "TransactionalOutbox" FOR EACH ROW EXECUTE FUNCTION reject_handoff()',
    );
    await h.callback(n, firstStatus, eventId, {}, h.secret, 500);
    expect(await h.db.providerCallbackLog.count({ where: { nodeRunId: n.id } })).toBe(0);
    await h.db.$executeRawUnsafe('DROP TRIGGER interrupt_handoff ON "TransactionalOutbox"');
    await h.db.$executeRawUnsafe('DROP FUNCTION reject_handoff()');

    const original = h.provider.pollTask.bind(h.provider);
    const gate = latch(),
      resume = latch();
    const spy = vi.spyOn(h.provider, 'pollTask').mockImplementationOnce(async (id) => {
      // Capture the opposite result before the new evidence arrives, then return it late.
      const stale = success
        ? { upstreamTaskId: id, status: 'FAILED' as const }
        : await original(id);
      gate.open();
      await resume.wait;
      return stale;
    });
    const pending = scan(r);
    try {
      await gate.wait;
      const inbox = await h.callback(n, firstStatus, eventId);
      expect(await h.callback(n, firstStatus, eventId)).toEqual(inbox);
      await h.callback(n, secondStatus, eventId, {}, h.secret, 409);
      expect(
        await h.db.transactionalOutbox.count({
          where: { aggregateId: inbox.id, eventType: 'PROVIDER_CALLBACK_RECEIVED' },
        }),
      ).toBe(1);
      await h.callback(n, secondStatus);
      expect(await h.node(n.id)).toMatchObject({
        status: 'UNKNOWN_TIMEOUT',
        conflictDetected: true,
      });
      await held(r, 'UNKNOWN_TIMEOUT');
    } finally {
      resume.open();
    }
    await pending;
    await held(r, 'UNKNOWN_TIMEOUT');
    expect(await h.db.providerCallbackLog.count({ where: { nodeRunId: n.id } })).toBe(2);
    expect(
      await h.db.reconciliationAlert.count({
        where: { nodeRunId: n.id, reason: 'CONFLICTING_PROVIDER_EVIDENCE' },
      }),
    ).toBe(1);
    if (!success) spy.mockImplementation(async (id) => ({ upstreamTaskId: id, status: 'FAILED' }));
    await Promise.all([h.tick(), scan(r)]);
    await closed(r, success);
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    spy.mockRestore();
  }
  const manual = await h.order();
  await h.tick();
  const attempt = await h.node(manual.first.id);
  await h.callback(attempt, 'SUCCEEDED');
  await h.callback(attempt, 'FAILED');
  await held(manual, 'UNKNOWN_TIMEOUT');
  const ops = await manual.s.person('operator', 'PLATFORM_OPS');
  const ticket = await h.db.opsTicket.create({
    data: {
      tenantId: manual.tenantId,
      operatorId: ops.userId,
      targetTaskId: manual.runId,
      reason: 'Verify provider receipt',
    },
  });
  const path = '/ops/tickets/' + ticket.id + '/nodes/' + attempt.id + '/reconcile';
  const decision = {
    logicalAttempt: attempt.logicalAttempt,
    evidenceVersion: (await h.node(attempt.id)).evidenceVersion,
    outcome: 'CONFIRMED_FAILURE',
    reason: 'Provider account confirms task failed without a delivery',
  };
  await h.api(manual.student, path, decision, 403);
  await h.api(ops, path, { ...decision, evidenceVersion: 0 }, 409);
  await held(manual, 'UNKNOWN_TIMEOUT');
  await h.api(ops, path, decision);
  await h.api(ops, path, decision);
  await h.tick();
  await closed(manual, false);
  expect(
    await h.db.auditLog.count({
      where: { action: 'PROVIDER_RECONCILED', actorId: ops.userId, resourceId: attempt.id },
    }),
  ).toBe(1);
}, 25_000);

it('T-R3 · queued cancellation, submitted cancellation at UNKNOWN, later success and confirmed cancellation each post once', async () => {
  const queued = await h.order();
  const cancel = (r: Order) => h.api(r.student, '/workflows/runs/' + r.runId + '/cancel', {});
  await cancel(queued);
  await cancel(queued);
  await h.tick();
  expect((await h.node(queued.first.id)).status).toBe('CANCELLED');
  expect(await h.keys('mock-order:*')).toHaveLength(0);
  await closed(queued, false);
  for (const success of [true, false]) {
    const r = await h.order();
    await h.tick();
    await cancel(r);
    await cancel(r);
    expect(await h.node(r.first.id)).toMatchObject({ cancelRequested: true, status: 'RUNNING' });
    const original = h.provider.pollTask.bind(h.provider);
    const cancelSpy = vi.spyOn(h.provider, 'cancelTask').mockResolvedValue({ cancelled: false });
    const poll = vi
      .spyOn(h.provider, 'pollTask')
      .mockImplementation(async (id) => ({ upstreamTaskId: id, status: 'UNKNOWN' }));
    await h.tick();
    expect(cancelSpy).toHaveBeenCalled();
    await held(r, 'UNKNOWN_TIMEOUT');
    poll.mockImplementation(
      success
        ? original
        : async (id) => ({ upstreamTaskId: id, status: 'FAILED', errorCode: 'CANCELLED' }),
    );
    await h.stale(r.runId);
    expect((await scan(r)).checked).toBe(1);
    expect((await h.node(r.first.id)).status).toBe(success ? 'SUCCEEDED' : 'CANCELLED');
    await closed(r, success);
    expect((await scan(r)).checked).toBe(0);
    poll.mockRestore();
    cancelSpy.mockRestore();
  }
}, 20_000);

it('T-R4 · digest is committed before PUT, interrupted upload and equal-length corruption both hold, third upload settles', async () => {
  const r = await h.order();
  await h.tick();
  const write = h.storage.upload.bind(h.storage);
  let count = 0;
  const observed: string[] = [];
  vi.spyOn(h.storage, 'upload').mockImplementation(async (input) => {
    const n = await h.node(r.first.id);
    expect(n.plannedObjectKey).toBe(input.key);
    expect(n.sourceByteLength).toBe(BigInt(input.body.byteLength));
    expect(n.sourceSha256).toBe(createHash('sha256').update(input.body).digest('hex'));
    expect(input.metadata).toEqual({
      'x-source-sha256': n.sourceSha256,
      'x-source-bytes': String(input.body.byteLength),
      'x-trace-id': (await h.parentRun(r.runId)).traceId,
    });
    count++;
    if (count === 3) return write(input);
    const bytes =
      count === 1 ? input.body.slice(0, 3) : Uint8Array.from(input.body, (b) => b ^ 0xff);
    const proof = await write({ ...input, body: bytes });
    observed.push(proof.sha256);
    if (count === 1) throw Error('Connection reset after a partial write');
    expect(proof.byteLength).toBe(input.body.byteLength);
    return proof;
  });
  for (let i = 0; i < 2; i++) {
    await h.tick();
    await held(r, 'TRANSFERRING');
    const n = await h.node(r.first.id);
    expect(observed[i]).toMatch(/^[a-f0-9]{64}$/);
    expect(observed[i]).not.toBe(n.sourceSha256);
    expect(await h.db.assetObject.count({ where: { nodeRunId: n.id } })).toBe(0);
  }
  await h.db.nodeRun.update({
    where: { id: r.first.id },
    data: {
      transferStartedAt: new Date(Date.now() - 25 * 3_600_000),
      sourceExpiresAt: new Date(Date.now() + 3_600_000),
    },
  });
  await h.tick();
  expect(count).toBe(3);
  await closed(r, true);
}, 15_000);

it('T-R5 · kill after PUT, empty-process recovery after 24h, temporary 5xx, damaged/missing expiry and a competing last upload', async () => {
  const cold = await h.order();
  await h.tick();
  const crashed = await child(h, cold, 'crash');
  expect(crashed.code, crashed.output).toBe(86);
  const saved = await h.node(cold.first.id);
  expect(saved.plannedObjectKey).toBeTruthy();
  expect(await h.storage.verifyObject(saved.plannedObjectKey!)).toMatchObject({
    readable: true,
    sha256: saved.sourceSha256,
    byteLength: Number(saved.sourceByteLength),
  });
  expect(await h.storage.readMetadata(saved.plannedObjectKey!)).toMatchObject({
    'x-source-sha256': saved.sourceSha256,
    'x-source-bytes': String(saved.sourceByteLength),
  });
  await held(cold, 'TRANSFERRING');
  expect(await h.db.assetObject.count({ where: { nodeRunId: saved.id } })).toBe(0);
  await h.expireWorker(saved.id);
  await h.expireSource(saved.id);
  await h.stale(cold.runId);
  const revived = await child(h, cold, 'recover');
  expect(revived.code, revived.output).toBe(0);
  expect(revived.pid).not.toBe(crashed.pid);
  expect(revived.output).toContain('"checked":1');
  await closed(cold, true);
  expect((await scan(cold)).checked).toBe(0);

  const write = h.storage.upload.bind(h.storage);
  for (const damaged of [true, false]) {
    const r = await h.order();
    await h.tick();
    const fail = vi.spyOn(h.storage, 'upload').mockImplementationOnce(async (input) => {
      if (damaged) await write({ ...input, body: Uint8Array.from(input.body, (b) => b ^ 0xff) });
      throw Error('Interrupted transfer');
    });
    await h.tick();
    fail.mockRestore();
    await held(r, 'TRANSFERRING');
    const n = await h.node(r.first.id);
    expect(n.sourceSha256).toBeTruthy();
    const proof = await h.storage.verifyObject(n.plannedObjectKey!);
    expect(proof.exists).toBe(damaged);
    if (damaged) {
      expect(proof.byteLength).toBe(Number(n.sourceByteLength));
      expect(proof.sha256).not.toBe(n.sourceSha256);
    }
    await h.expireSource(n.id);
    await h.stale(r.runId);
    vi.spyOn(h.storage, 'verifyObject').mockRejectedValueOnce(new Error('Storage 503'));
    expect((await scan(r)).checked).toBe(1);
    await held(r, 'TRANSFERRING');
    expect((await scan(r)).checked).toBe(1);
    await closed(r, false);
    expect((await scan(r)).checked).toBe(0);
    expect(
      await h.db.reconciliationAlert.count({
        where: { nodeRunId: n.id, reason: { startsWith: 'DAMAGED_OBJECT_CLEANUP' } },
      }),
    ).toBe(damaged ? 1 : 0);
    vi.restoreAllMocks();
  }
  const r = await h.order();
  await h.tick();
  const gate = latch(),
    resume = latch();
  const pending = vi.spyOn(h.storage, 'upload').mockImplementationOnce(async (input) => {
    gate.open();
    await resume.wait;
    return write(input);
  });
  const writer = h.tick();
  try {
    await gate.wait;
    const live = await h.node(r.first.id);
    expect(live.transferLeaseEpoch).toBe(1);
    expect(live.transferLeaseExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    await h.expireSource(live.id);
    await h.stale(r.runId);
    expect(await scan(r)).toEqual({ acquired: true, checked: 0 });
    await held(r, 'TRANSFERRING');
  } finally {
    resume.open();
  }
  await writer;
  expect(pending).toHaveBeenCalledOnce();
  await closed(r, true);
  const lost = await h.order();
  await h.tick();
  vi.spyOn(h.storage, 'upload').mockRejectedValueOnce(new Error('Before PUT'));
  await h.tick();
  await held(lost, 'TRANSFERRING');
  const obsolete = await claimNode(h.db, lost.tenantId, lost.first.id, 'old-transfer', h.account);
  expect(obsolete?.action).toBe('transfer');
  await h.expireWorker(lost.first.id);
  await h.expireSource(lost.first.id);
  await h.stale(lost.runId);
  const verifying = latch(),
    release = latch();
  const verify = h.storage.verifyObject.bind(h.storage);
  vi.spyOn(h.storage, 'verifyObject').mockImplementationOnce(async (key) => {
    verifying.open();
    await release.wait;
    return verify(key);
  });
  const expiry = scan(lost);
  try {
    await verifying.wait;
    expect(
      await pinSource(
        h.db,
        obsolete!,
        0,
        obsolete!.node.sourceSha256!,
        Number(obsolete!.node.sourceByteLength),
        'image/png',
      ),
    ).toBeNull();
    await held(lost, 'TRANSFERRING');
  } finally {
    release.open();
  }
  expect((await expiry).checked).toBe(1);
  await closed(lost, false);
  expect(await verify(obsolete!.node.plannedObjectKey!)).toMatchObject({ exists: false });
}, 45_000);
