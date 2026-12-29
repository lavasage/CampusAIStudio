import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { manualPatrolQueue } from '../../api/src/modules/ops/patrol-queue.js';
import { Consumer } from '../src/consumer.js';
import { QUEUE_NAMES } from '../src/queues.js';
import { redisOptions, startWorker } from '../src/runtime.js';
import { harness, invariant, steps, type Harness } from './fixture.js';

let h: Harness;
let stop: Awaited<ReturnType<typeof startWorker>> | undefined;
const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
const env = () => ({
  DATABASE_URL: h.database.url,
  REDIS_URL: url,
  WORKER_QUEUE_PREFIX: h.prefix,
  STORAGE_LOCAL_DIR: h.root,
  STORAGE_PROVIDER: 'local',
  AI_GATEWAY_PROVIDER: 'mock',
  PROVIDER_ACCOUNT: h.account,
  NODE_ENV: 'test',
});
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  try {
    await stop?.();
  } finally {
    stop = undefined;
    vi.restoreAllMocks();
    await h?.close();
  }
}, 30_000);

async function preparePolls() {
  // Submit both orders normally, then hold the next outbox delivery so only patrol can poll.
  expect(await h.tick()).toBe(2);
  expect(await h.db.nodeRun.count({ where: { status: 'RUNNING' } })).toBe(2);
  const held = await h.db.transactionalOutbox.updateMany({
    where: { status: 'PENDING' },
    data: { availableAt: new Date(Date.now() + 3_600_000) },
  });
  expect(held.count).toBe(2);
}

function transferLeaseAfterOne() {
  const execute = Consumer.prototype.execute;
  // Let the real provider poll, object transfer and settlement commit before the takeover.
  return vi.spyOn(Consumer.prototype, 'execute').mockImplementationOnce(async function (
    this: Consumer,
    tenantId,
    nodeId,
  ) {
    const checked = await execute.call(this, tenantId, nodeId);
    await h.db.patrolLease.update({
      where: { tenantId_name: { tenantId, name: 'provider-timeout' } },
      data: {
        leaseOwner: 'successor',
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    return checked;
  });
}

it('fails a manual patrol after one real settlement, preserves the successor and recovers only outstanding work', async () => {
  const r = await h.order();
  const { tenantId, student, spaceId, assignmentId } = r;
  const { runId: second } = (await h.api(
    student,
    '/workflows/runs',
    {
      spaceId,
      assignmentId,
      prompt: 'Second order',
      steps: [steps[0]!],
    },
    202,
    randomUUID(),
  )) as { runId: string };
  await preparePolls();
  const api = manualPatrolQueue(env());
  const operator = await r.s.person('operator', 'PLATFORM_OPS');
  const queue = new Queue(QUEUE_NAMES.TIMEOUT_PATROL, {
    prefix: h.prefix,
    connection: redisOptions(url),
  });
  const submit = async () => {
    const { id } = await api.submit(operator, randomUUID());
    await vi.waitFor(
      async () => expect(['failed', 'completed']).toContain(await queue.getJobState(id)),
      { timeout: 8000 },
    );
    return { job: await queue.getJob(id), result: await api.status(operator, id) };
  };
  const lease = { tenantId, name: 'provider-timeout' };
  const where = { tenantId_name: lease };
  try {
    stop = await startWorker(env());
    // Complete the initial automatic scan before making either order eligible.
    await vi.waitFor(
      async () =>
        expect(
          await h.db.reconciliationRun.count({ where: { tenantId, completedAt: { not: null } } }),
        ).toBe(1),
      { timeout: 8000 },
    );
    await h.stale(second);
    await h.db.workflowRun.update({
      where: { id: r.runId },
      data: { enqueuedAt: new Date(Date.now() - 32 * 60_000) },
    });
    const calls = transferLeaseAfterOne();
    const first = await submit();
    const interrupted = await h.db.reconciliationRun.findFirstOrThrow({
      where: { tenantId },
      orderBy: { startedAt: 'desc' },
    });
    console.log(
      'MANUAL',
      JSON.stringify({
        eligible: 2,
        visited: calls.mock.calls.length,
        state: await first.job?.getState(),
        progress: first.job?.progress,
        markedComplete: !!interrupted.completedAt,
        display: first.result.status,
      }),
    );
    expect(calls).toHaveBeenCalledTimes(1);
    expect(first.result.status).toBe('FAILED');
    expect(first.result.checked).toBe(1);
    expect(await first.job?.getState()).toBe('failed');
    expect(first.job?.progress).toEqual({ checked: 1 });
    expect(interrupted.completedAt).toBeNull();
    expect(await h.db.patrolLease.findUniqueOrThrow({ where })).toMatchObject({
      leaseOwner: 'successor',
    });
    expect(await h.parentRun(r.runId)).toMatchObject({ settledPoints: 13, frozenPoints: 0 });
    expect(await h.parentRun(second)).toMatchObject({ settledPoints: 0, frozenPoints: 13 });
    expect(await h.entries(second)).toHaveLength(0);
    expect(await h.db.assetObject.count({ where: { tenantId } })).toBe(1);
    expect((await submit()).result).toMatchObject({ status: 'BUSY', checked: 0 });
    expect(await h.db.reconciliationRun.count({ where: { tenantId } })).toBe(2);
    await h.db.patrolLease.update({ where, data: { leaseExpiresAt: new Date(0) } });
    const recovery = await submit();
    expect(recovery.result).toMatchObject({ status: 'COMPLETED', checked: 1 });
    expect((await submit()).result).toMatchObject({ status: 'COMPLETED', checked: 0 });
    expect(calls).toHaveBeenCalledTimes(2);
    for (const id of [r.runId, second]) {
      expect(await h.entries(id)).toEqual([
        expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
      ]);
      expect(await h.parentRun(id)).toMatchObject({
        accountingFinalized: true,
        settledPoints: 13,
        frozenPoints: 0,
        releasedPoints: 0,
      });
    }
    expect(await h.db.assetObject.count({ where: { tenantId } })).toBe(2);
    expect(
      await h.db.reconciliationRun.findMany({ where: { tenantId, completedAt: null } }),
    ).toEqual([interrupted]);
    expect(await h.db.patrolLease.count({ where: lease })).toBe(0);
    await invariant(h.db, r.s);
    console.log(
      'RECOVERED',
      JSON.stringify({
        busy: 0,
        recovery: recovery.result.checked,
        replay: 0,
        assets: 2,
        settlements: [13, 13],
        frozen: 0,
      }),
    );
  } finally {
    await api.close();
    await queue.close();
  }
}, 40_000);

it('checks ownership after the last node and continues automatic patrols for the next tenant', async () => {
  const first = await h.order(),
    second = await h.order();
  await preparePolls();
  await h.stale(first.runId);
  await h.stale(second.runId);
  const calls = transferLeaseAfterOne();
  stop = await startWorker(env());
  await vi.waitFor(
    async () =>
      expect(
        await h.db.reconciliationRun.count({ where: { completedAt: { not: null } } }),
      ).toBeGreaterThan(0),
    { timeout: 8000 },
  );
  await stop();
  stop = undefined;
  expect(calls).toHaveBeenCalledTimes(2);
  const interruptedTenant = calls.mock.calls[0]![0];
  const receipts = await h.db.reconciliationRun.findMany();
  expect(receipts).toHaveLength(2);
  const interrupted = receipts.find((r) => r.tenantId === interruptedTenant);
  const other = receipts.find((r) => r.tenantId !== interruptedTenant);
  console.log(
    'AUTOMATIC',
    JSON.stringify({
      visited: calls.mock.calls.length,
      interruptedMarked: !!interrupted?.completedAt,
      otherCompleted: !!other?.completedAt,
    }),
  );
  expect(interrupted?.completedAt).toBeNull();
  expect(other?.completedAt).toBeInstanceOf(Date);
  expect(
    await h.db.patrolLease.count({
      where: { tenantId: interruptedTenant, leaseOwner: 'successor' },
    }),
  ).toBe(1);
  for (const r of [first, second]) {
    expect(await h.entries(r.runId)).toEqual([
      expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 13 }),
    ]);
    await invariant(h.db, r.s);
  }
}, 30_000);
