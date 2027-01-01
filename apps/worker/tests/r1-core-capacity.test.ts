import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { Consumer } from '../src/consumer.js';
import { transferLimits } from '../src/transfer.js';
import { harness, steps, invariant } from './fixture.js';

it('rejects invalid transfer and capacity values before starting workers', () => {
  for (const name of ['CAS_STORAGE_MAX_BYTES', 'CAS_TRANSFER_MAX_BYTES']) {
    expect(() => transferLimits({ [name]: '0' })).toThrow(name);
    expect(() => transferLimits({ [name]: '1.2' })).toThrow(name);
  }
});

it('atomically reserves one tenant capacity across workers, keeps failed holds, recovers after raising quota', async () => {
  const h = await harness();
  try {
    const one = await h.order();
    const { tenantId, student, spaceId, assignmentId } = one;
    const input = { spaceId, assignmentId, prompt: 'Another', steps: [steps[0]!] };
    const two = await h.api(student, '/workflows/runs', input, 202, randomUUID());
    const second = await h.db.nodeRun.findFirstOrThrow({ where: { workflowRunId: two.runId } });
    const orders = [one.first.id, second.id];
    const make = (capacity: number) =>
      new Consumer(h.db, h.provider, h.storage, randomUUID(), h.account, 0, {
        storageMaxBytes: capacity,
        sourceMaxBytes: 1000,
      });
    const a = make(5),
      b = make(5);
    const poll = vi.spyOn(h.provider, 'pollTask').mockImplementation(async (id) => ({
      upstreamTaskId: id,
      status: 'SUCCEEDED',
      actualPoints: 13,
      artifactUrls: ['data:text/plain,hello'],
    }));
    expect(
      await Promise.all([a.execute(tenantId, orders[0]!), b.execute(tenantId, orders[1]!)]),
    ).toEqual([true, true]);
    const results = await Promise.all(orders.map((id) => h.node(id)));
    expect(results.map((n) => n.status).sort()).toEqual(['SUCCEEDED', 'UNKNOWN_TIMEOUT']);
    const held = results.find((n) => n.status === 'UNKNOWN_TIMEOUT')!;
    expect(held.frozenPoints).toBe(13);
    expect(await h.entries(held.workflowRunId)).toEqual([]);
    expect(await h.db.assetObject.count({ where: { tenantId } })).toBe(1);
    expect(await h.db.reconciliationAlert.findMany({ where: { tenantId } })).toMatchObject([
      { reason: 'STORAGE_CAPACITY', nodeRunId: held.id },
    ]);
    expect(await a.execute(tenantId, held.id)).toBe(true);
    expect((await h.node(held.id)).status).toBe('UNKNOWN_TIMEOUT');
    expect(await make(10).execute(tenantId, held.id)).toBe(true);
    expect(await h.entries(held.workflowRunId)).toMatchObject([
      { eventType: 'SETTLED', deltaPoints: 13 },
    ]);
    expect(await h.db.assetObject.count({ where: { tenantId } })).toBe(2);
    expect(poll).toHaveBeenCalledTimes(4);
    await invariant(h.db, one.s);
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 120_000);

it('an oversized source never reaches storage and leaves a traceable hold', async () => {
  const h = await harness();
  try {
    const order = await h.order();
    const limited = new Consumer(
      h.db,
      h.provider,
      h.storage,
      randomUUID(),
      h.account,
      0,
      transferLimits({ CAS_TRANSFER_MAX_BYTES: '2' }),
    );
    const upload = vi.spyOn(h.storage, 'upload');
    await limited.execute(order.tenantId, order.first.id);
    await limited.execute(order.tenantId, order.first.id);
    expect((await h.node(order.first.id)).status).toBe('UNKNOWN_TIMEOUT');
    expect(
      await h.db.reconciliationAlert.findMany({ where: { tenantId: order.tenantId } }),
    ).toMatchObject([{ reason: 'TRANSFER_SIZE_LIMIT' }]);
    expect(upload).not.toHaveBeenCalled();
    expect(await h.entries(order.runId)).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 120_000);
