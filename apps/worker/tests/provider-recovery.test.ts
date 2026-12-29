import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VolcengineArkAdapter } from '../../api/src/adapters/ai-gateway/ark.js';
import { patrol } from '../src/patrol.js';
import { NotEnqueued, relayOnce } from '../src/relay.js';
import { harness, latch, steps, type Harness } from './fixture.js';

let h: Harness;
const env = { VOLC_ARK_API_KEY: 'test', VOLC_ARK_BASE_URL: 'https://ark.example.test' };
beforeEach(async () => {
  h = await harness();
}, 120_000);
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close();
});

it('requires a new Ark video GET after conflicting evidence, including when the first recheck is unavailable', async () => {
  const order = await h.order({ steps: [steps[2]!] });
  const id = 'video-recheck';
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ id }))
    .mockResolvedValueOnce(
      Response.json({
        id,
        status: 'succeeded',
        content: { video_url: 'data:video/mp4;base64,dmlkZW8=' },
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ id, status: 'failed' }));
  const consumer = h.makeConsumer(new VolcengineArkAdapter(env, transport));
  h.use(consumer);
  vi.spyOn(h.storage, 'upload').mockRejectedValueOnce(new Error('PUT interrupted'));
  await h.tick();
  const first = await h.node(order.first.id);
  expect(first).toMatchObject({ status: 'TRANSFERRING', upstreamTaskId: id, frozenPoints: 248 });
  const eventId = randomUUID();
  const callback = () => h.callback(first, 'FAILED', eventId);
  const inbox = await callback();
  expect(await h.node(first.id)).toMatchObject({
    conflictDetected: true,
    status: 'UNKNOWN_TIMEOUT',
  });
  expect(await consumer.execute(order.tenantId, first.id)).toBe(true);
  expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET']);
  expect(await h.entries(order.runId)).toEqual([]);
  expect(await h.parentRun(order.runId)).toMatchObject({ frozenPoints: 248, settledPoints: 0 });
  expect(await consumer.execute(order.tenantId, first.id)).toBe(true);
  expect(await callback()).toEqual(inbox);
  await h.tick();
  expect(transport.mock.calls.slice(1).map(([url]) => String(url))).toEqual(
    Array(3).fill(env.VOLC_ARK_BASE_URL + '/contents/generations/tasks/' + id),
  );
  expect(await h.parentRun(order.runId)).toMatchObject({
    status: 'FAILED',
    frozenPoints: 0,
    settledPoints: 0,
    releasedPoints: 248,
  });
  expect(await h.db.assetObject.count({ where: { nodeRunId: first.id } })).toBe(0);
  expect(await h.entries(order.runId)).toEqual([
    expect.objectContaining({ eventType: 'RELEASED', deltaPoints: 248 }),
  ]);
}, 20_000);

const originalUrl = 'https://artifacts.example.test/clip.mp4?lease=first';
const renewedUrl = 'https://artifacts.example.test/clip.mp4?lease=second';
const video = 'the same authoritative video bytes';
it.each([
  { receipt: 'original URL', url: originalUrl, body: video },
  { receipt: 'renewed URL', url: renewedUrl, body: video },
  { receipt: 'renewed URL with altered bytes', url: renewedUrl, body: video.toUpperCase() },
  { receipt: 'renewed URL with truncated bytes', url: renewedUrl, body: video.slice(1) },
])(
  'checks the pinned Ark video after a conflicting callback ($receipt)',
  async ({ url, body }) => {
    const order = await h.order({ steps: [steps[2]!] });
    const id = 'video-renewal';
    const endpoint = env.VOLC_ARK_BASE_URL + '/contents/generations/tasks';
    const success = (video_url: string) =>
      Response.json({ id, status: 'succeeded', content: { video_url } });
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id }))
      .mockResolvedValueOnce(success(originalUrl))
      .mockResolvedValueOnce(success(url));
    const consumer = h.makeConsumer(new VolcengineArkAdapter(env, transport));
    h.use(consumer);
    let activeUrl = originalUrl;
    const read = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input) !== activeUrl) return new Response(null, { status: 410 });
      return new Response(activeUrl === originalUrl ? video : body, {
        headers: { 'content-type': 'video/mp4' },
      });
    });
    const upload = vi
      .spyOn(h.storage, 'upload')
      .mockRejectedValueOnce(new Error('Interrupted before PUT'));
    await h.tick();
    const first = await h.node(order.first.id);
    const sha256 = createHash('sha256').update(video).digest('hex');
    const byteLength = Buffer.byteLength(video);
    const key = first.plannedObjectKey!;
    expect(first).toMatchObject({
      status: 'TRANSFERRING',
      upstreamTaskId: id,
      logicalAttempt: 1,
      frozenPoints: 248,
      sourceSha256: sha256,
      sourceByteLength: BigInt(byteLength),
      transferPlan: [{ key, source: { artifactUrl: originalUrl }, sha256, byteLength }],
    });
    expect(await h.storage.verifyObject(key)).toMatchObject({ exists: false });
    expect(upload).toHaveBeenCalledOnce();
    expect(read.mock.calls.map(([input]) => String(input))).toEqual([originalUrl]);

    if (body !== video) {
      // Let the worker record a real 410 before the replacement URL is known.
      activeUrl = url;
      await consumer.execute(order.tenantId, first.id);
      expect((await h.node(first.id)).sourceExpiresAt).toBeInstanceOf(Date);
    }
    const eventId = randomUUID();
    const callback = () => h.callback(first, 'FAILED', eventId);
    const inbox = await callback();
    expect(await h.node(first.id)).toMatchObject({
      status: 'UNKNOWN_TIMEOUT',
      conflictDetected: true,
      frozenPoints: 248,
    });
    expect(await h.entries(order.runId)).toEqual([]);
    await h.db.nodeRun.update({
      where: { id: first.id },
      data: { transferStartedAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    await h.stale(order.runId);
    activeUrl = url;
    read.mockClear();
    expect(await consumer.execute(order.tenantId, first.id)).toBe(true);
    const scan = () => patrol(h.db, order.tenantId, 'ark-renewal', consumer);
    await scan();
    const entries = await h.entries(order.runId);
    expect(await callback()).toEqual(inbox);
    await scan();
    expect(await h.entries(order.runId)).toEqual(entries);
    expect(transport.mock.calls.map(([input, init]) => [init?.method, String(input)])).toEqual([
      ['POST', endpoint],
      ['GET', endpoint + '/' + id],
      ['GET', endpoint + '/' + id],
    ]);
    const assets = await h.db.assetObject.findMany({ where: { nodeRunId: first.id } });
    if (body === video) {
      expect(await h.parentRun(order.runId)).toMatchObject({
        status: 'SUCCEEDED',
        frozenPoints: 0,
        settledPoints: 248,
        releasedPoints: 0,
      });
      expect(assets).toMatchObject([{ objectKey: key, sha256, byteLength: BigInt(byteLength) }]);
      expect((await h.content(order.student, assets[0]!.id)).bytes).toEqual(Buffer.from(video));
      expect(entries).toEqual([
        expect.objectContaining({ eventType: 'SETTLED', deltaPoints: 248 }),
      ]);
    } else {
      expect(await h.parentRun(order.runId)).toMatchObject({
        accountingFinalized: false,
        frozenPoints: 248,
        settledPoints: 0,
        releasedPoints: 0,
      });
      expect(assets).toEqual([]);
      expect(entries).toEqual([]);
      expect(upload).toHaveBeenCalledOnce();
    }
    expect(new Set(read.mock.calls.map(([input]) => String(input)))).toEqual(new Set([url]));
    expect(await h.node(first.id)).toMatchObject({
      plannedObjectKey: key,
      sourceSha256: sha256,
      sourceByteLength: BigInt(byteLength),
      sourceExpiresAt: null,
      transferPlan: [{ key, source: { artifactUrl: url }, sha256, byteLength }],
    });
  },
  20_000,
);

it('finishes a cancellation that races a local rejection, but holds a lost acknowledgement until the accepted order is found', async () => {
  for (const accepted of [false, true]) {
    const r = await h.order();
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
    const ark = new VolcengineArkAdapter({ ...env, AI_GATEWAY_FAILURE_THRESHOLD: '1' }, transport);
    await ark.pollTask('prime');
    const provider = accepted ? h.provider : ark;
    const consumer = h.makeConsumer(provider);
    const entered = latch(),
      resume = latch();
    const submit = provider.submit.bind(provider);
    const send = vi.spyOn(provider, 'submit').mockImplementationOnce(async (req) => {
      entered.open();
      await resume.wait;
      const receipt = await submit(req);
      if (accepted) throw new Error('Lost acknowledgement for ' + receipt.upstreamTaskId);
      return receipt;
    });
    const running = consumer.execute(r.tenantId, r.first.id);
    try {
      await entered.wait;
      await h.api(r.student, '/workflows/runs/' + r.runId + '/cancel', {});
      expect(await h.entries(r.runId)).toEqual([]);
      expect(await h.parentRun(r.runId)).toMatchObject({ frozenPoints: 13, cancelRequested: true });
    } finally {
      resume.open();
    }
    expect(await running).toBe(true);
    expect(await h.node(r.first.id)).toMatchObject({
      status: 'RETRY_WAIT',
      cancelRequested: true,
      retryUnsubmitted: !accepted,
      upstreamTaskId: null,
    });
    if (accepted) {
      vi.spyOn(h.provider, 'findByKey').mockResolvedValueOnce(null);
      expect(await consumer.execute(r.tenantId, r.first.id)).toBe(true);
      expect(await h.node(r.first.id)).toMatchObject({
        status: 'UNKNOWN_TIMEOUT',
        frozenPoints: 13,
      });
      expect(await h.entries(r.runId)).toEqual([]);
    }
    expect(await consumer.execute(r.tenantId, r.first.id)).toBe(true);
    expect(await h.node(r.first.id)).toMatchObject({ status: 'CANCELLED', frozenPoints: 0 });
    expect(await h.entries(r.runId)).toEqual([
      expect.objectContaining({ eventType: 'RELEASED', deltaPoints: 13 }),
    ]);
    expect(send).toHaveBeenCalledOnce();
    expect(await h.keys('mock-order:*')).toHaveLength(accepted ? 1 : 0);
    expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
    vi.restoreAllMocks();
  }
}, 20_000);

it('cancels a retry stopped by the local Ark circuit before any POST, even on concurrent replay', async () => {
  const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 503 }));
  const ark = new VolcengineArkAdapter(
    {
      ...env,
      AI_GATEWAY_FAILURE_THRESHOLD: '1',
      AI_GATEWAY_COOLDOWN_MS: '600000',
    },
    transport,
  );
  await ark.pollTask('unrelated-video');
  const submit = vi.spyOn(ark, 'submit');
  const consumer = h.makeConsumer(ark, h.storage, 60_000);
  h.use(consumer);
  const r = await h.order();
  await h.tick();
  await expect(submit.mock.results[0]!.value).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
  expect(await h.node(r.first.id)).toMatchObject({
    status: 'RETRY_WAIT',
    retryUnsubmitted: true,
    upstreamTaskId: null,
    frozenPoints: 13,
  });
  expect(await h.entries(r.runId)).toEqual([]);
  // A failed duplicate wakeup cannot cancel the still-eligible retry on the student's behalf.
  const duplicate = await h.db.transactionalOutbox.create({
    data: {
      tenantId: r.tenantId,
      aggregateId: r.first.id,
      aggregateType: 'NodeRun',
      eventType: 'NODE_READY',
      payloadJson: { nodeId: r.first.id },
      attempts: 4,
      availableAt: new Date(0),
    },
  });
  expect(
    await relayOnce(h.db, 'obsolete-wakeup', async (row) => {
      expect(row.id).toBe(duplicate.id);
      throw new NotEnqueued('Unavailable before add');
    }),
  ).toBe(1);
  expect(
    await h.db.transactionalOutbox.findUniqueOrThrow({ where: { id: duplicate.id } }),
  ).toMatchObject({
    status: 'DEAD_LETTER',
    attempts: 5,
    enqueueUncertain: false,
  });
  expect(await h.entries(r.runId)).toEqual([]);
  expect((await h.node(r.first.id)).status).toBe('RETRY_WAIT');
  const cancel = () => h.api(r.student, '/workflows/runs/' + r.runId + '/cancel', {});
  await Promise.all([cancel(), cancel()]);
  expect(await h.node(r.first.id)).toMatchObject({
    status: 'CANCELLED',
    accountingFinalized: true,
  });
  await h.stale(r.runId);
  expect(await patrol(h.db, r.tenantId, 'cancel-replay', consumer)).toEqual({
    acquired: true,
    checked: 0,
  });
  expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  expect(await h.parentRun(r.runId)).toMatchObject({
    frozenPoints: 0,
    settledPoints: 0,
    releasedPoints: 13,
  });
  expect(await h.entries(r.runId)).toEqual([
    expect.objectContaining({ eventType: 'RELEASED', deltaPoints: 13 }),
  ]);
}, 20_000);
