import { randomUUID } from 'node:crypto';
import { it, expect, vi } from 'vitest';
import { VolcengineArkAdapter } from '../../api/src/adapters/ai-gateway/ark.js';
import { Consumer } from '../src/consumer.js';
import { transferLimits } from '../src/transfer.js';
import { harness, steps, latch } from './fixture.js';

const env = {
  NODE_ENV: 'production',
  AI_GATEWAY_PROVIDER: 'volcengine-ark',
  VOLC_ARK_API_KEY: 'fixture',
  CAS_ARK_ARTIFACT_HOSTS: 'cdn.example.com',
  CAS_ARK_MODELS: JSON.stringify({
    'seedream-5.5:text-to-image': 'ep-image',
    'seedance-2.0-mini:text-to-video': 'ep-video',
  }),
};

it('renews a slow submit and after an ambiguous timeout never submits again or releases the hold on restart', async () => {
  const h = await harness();
  const started = latch(),
    done = latch();
  try {
    const order = await h.order({ steps: [steps[2]!] });
    const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      started.open();
      await done.wait;
      return new Response(null, { status: 504 });
    });
    const make = () => h.makeConsumer(new VolcengineArkAdapter(env, transport));
    const attempt = () => make().execute(order.tenantId, order.first.id);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const running = attempt();
    await started.wait;
    try {
      await h.db.nodeRun.update({
        where: { id: order.first.id },
        data: { workerLeaseExpiresAt: new Date(Date.now() + 10000) },
      });
      await vi.advanceTimersByTimeAsync(20000);
      await vi.waitFor(async () =>
        expect((await h.node(order.first.id)).workerLeaseExpiresAt!.getTime()).toBeGreaterThan(
          Date.now() + 30000,
        ),
      );
      expect(await attempt()).toBe(false);
    } finally {
      done.open();
      await running;
      vi.useRealTimers();
    }
    await attempt();
    expect(transport).toHaveBeenCalledOnce();
    expect(await h.node(order.first.id)).toMatchObject({
      status: 'UNKNOWN_TIMEOUT',
      upstreamTaskId: null,
      frozenPoints: 248,
    });
    expect(await h.entries(order.runId)).toEqual([]);
  } finally {
    done.open();
    vi.useRealTimers();
    await h.close();
  }
}, 120000);

it('checks a persisted manifest against current host policy before retry without another billed submit', async () => {
  const h = await harness();
  try {
    const order = await h.order();
    const url = 'https://cdn.example.com/asset';
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ url }] }));
    const download = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('Interrupted'))
      .mockResolvedValueOnce(new Response('asset'));
    const run = (hosts: string) => {
      const config = { ...env, CAS_ARK_ARTIFACT_HOSTS: hosts };
      return new Consumer(
        h.db,
        new VolcengineArkAdapter(config, transport),
        h.storage,
        randomUUID(),
        h.account,
        0,
        transferLimits(config),
      ).execute(order.tenantId, order.first.id);
    };
    await run('cdn.example.com');
    expect(await h.node(order.first.id)).toMatchObject({
      status: 'TRANSFERRING',
      frozenPoints: 13,
    });
    await run('replacement.example.com');
    expect(download).toHaveBeenCalledOnce();
    expect(await h.entries(order.runId)).toEqual([]);
    expect(await h.node(order.first.id)).toMatchObject({
      status: 'TRANSFERRING',
      frozenPoints: 13,
    });
    expect(
      await h.db.reconciliationAlert.count({
        where: { tenantId: order.tenantId, resolvedAt: null, reason: 'DISPUTED_PROVIDER_CHARGE' },
      }),
    ).toBe(1);
    await run('cdn.example.com');
    await run('cdn.example.com');
    expect(await h.entries(order.runId)).toMatchObject([{ eventType: 'SETTLED', deltaPoints: 13 }]);
    expect(
      await h.db.reconciliationAlert.count({
        where: { tenantId: order.tenantId, resolvedAt: null },
      }),
    ).toBe(0);
    expect(download).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    await h.close();
  }
}, 120000);
