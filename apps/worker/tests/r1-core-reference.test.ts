import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  supportsGatewayStep,
  VolcengineArkAdapter,
} from '../../api/src/adapters/ai-gateway/index.js';
import {
  referenceLimit,
  validInlineImage,
} from '../../api/src/adapters/ai-gateway/reference-image.js';
import { harness, steps, invariant, type Harness, type Order } from './fixture.js';

let h: Harness;
const board = {
  draft: 'Private draft',
  shots: ['Wide', 'Close'],
  styleRef: 'Charcoal',
  lockStyle: true,
  camera: 'Tracking',
  ratio: '16:9',
  narration: 'Private narration',
  soundtrack: 'Ambient',
};
const env = {
  AI_GATEWAY_PROVIDER: 'volcengine-ark',
  VOLC_ARK_API_KEY: 'fixture',
  CAS_ARK_ARTIFACT_HOSTS: 'cdn.example.com',
  CAS_ARK_MODELS: JSON.stringify({
    'seedream-5.5:image-to-image': 'ep-img',
    'seedance-2.0-mini:image-to-video': {
      endpoint: 'ep-vid',
      resolutions: ['720p'],
      durations: [5],
    },
  }),
};
const runs = '/workflows/runs';
const input = (order: Order, referenceAssetId: string, index = 0) => ({
  spaceId: order.spaceId,
  assignmentId: order.assignmentId,
  prompt: 'A synthetic courtyard',
  steps: [{ ...steps[index]!, referenceAssetId }],
  board,
});
const submit = (order: Order, payload: object, expected = 202, key = randomUUID()) =>
  h.api(order.student, runs, { ...payload }, expected, key);
const firstNode = (runId: string) =>
  h.db.nodeRun.findFirstOrThrow({
    where: { workflowRunId: runId, isActiveAttempt: true },
    orderBy: { stepIndex: 'asc' },
  });
async function source() {
  const order = await h.order();
  const consumer = h.makeConsumer();
  const started = Date.now();
  for (let i = 0; i < 2; i++) await consumer.execute(order.tenantId, order.first.id);
  const asset = await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: order.first.id } });
  expect(asset.contentType).toBe('image/png');
  expect(asset.createdAt.getTime()).toBeGreaterThanOrEqual(started - 1000);
  expect(asset.createdAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
  return { asset, order };
}
beforeAll(async () => {
  h = await harness();
}, 120000);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await h?.close();
}, 30000);

it('freezes the board once and passes only an integrity-checked inline original to the selected image and video endpoints', async () => {
  const { order, asset } = await source();
  const { tenantId, student } = order;
  const original = (await h.content(student, asset.id)).bytes;
  const inline = 'data:image/png;base64,' + original.toString('base64');
  const read = vi.spyOn(h.storage, 'openDownload');
  const network = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('No external connection'));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const transport = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ url: 'https://cdn.example.com/fixture' }] }))
    .mockResolvedValueOnce(Response.json({ id: 'video-task' }))
    .mockResolvedValueOnce(Response.json({ id: 'video-task', status: 'running' }));
  const consumer = h.makeConsumer(new VolcengineArkAdapter(env, transport));
  network.mockResolvedValueOnce(
    new Response('fixture-result', { headers: { 'content-type': 'image/png' } }),
  );
  for (const index of [0, 2]) {
    const payload = input(order, asset.id, index);
    const key = randomUUID();
    const { runId } = await submit(order, payload, 202, key);
    const replay = await submit(
      order,
      { ...payload, board: { ...board, draft: 'later edit' } },
      202,
      key,
    );
    expect(replay.runId).toBe(runId);
    const node = await firstNode(runId);
    const snapshot = (await h.parentRun(runId)).intentSnapshot;
    expect(snapshot).toMatchObject({ board, steps: [{ referenceAssetId: asset.id }] });
    const event = await h.db.transactionalOutbox.findFirstOrThrow({
      where: { aggregateId: runId },
    });
    const serialized = JSON.stringify([snapshot, event.payloadJson]);
    expect(serialized).not.toContain('data:');
    expect(serialized).not.toContain(asset.objectKey);
    expect(serialized).not.toContain('https:');
    expect(JSON.stringify(event.payloadJson)).not.toContain('Private draft');
    await consumer.execute(tenantId, node.id);
  }
  expect(read).toHaveBeenCalledTimes(2);
  expect(transport.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST', 'GET']);
  const bodies = transport.mock.calls.slice(0, 2).map(([, init]) => JSON.parse(String(init!.body)));
  expect(bodies[0]).toMatchObject({ model: 'ep-img', image: inline });
  expect(bodies[1]).toMatchObject({
    model: 'ep-vid',
    content: [
      { type: 'text' },
      { type: 'image_url', role: 'first_frame', image_url: { url: inline } },
    ],
  });
  expect(JSON.stringify(bodies)).not.toContain('Private draft');
  expect(JSON.stringify(bodies)).not.toContain(asset.id);
  expect(network).toHaveBeenCalledOnce();
  expect(String(network.mock.calls[0]![0])).toBe('https://cdn.example.com/fixture');
  await invariant(h.db, order.s);
}, 30000);

it('blocks shared originals, other schools, assignments, inactive attempts, wrong media, oversize and external inputs before any charge', async () => {
  const { order, asset } = await source();
  const { tenantId, spaceId } = order;
  const peer = await order.s.person('peer', 'STUDENT');
  const member = { tenantId, spaceId, userId: peer.userId };
  await h.db.spaceMember.create({ data: member });
  await h.db.memberWallet.create({ data: { ...member, personalLimitPoints: 500 } });
  const where = { id: asset.id };
  await h.db.assetObject.update({ where, data: { sharedScope: 'PROJECT' } });
  expect((await h.content(peer, asset.id)).status).toBe(200);
  const other = await h.order();
  const assignment = await h.db.assignment.create({
    data: {
      tenantId,
      spaceId,
      title: 'Other',
      billingUnit: 'PER_STEP',
      allowedModelIds: [steps[0]!.modelId],
    },
  });
  const payload = input(order, asset.id);
  const before = await h.db.walletLedgerEntry.count();
  await h.api(peer, runs, payload, 403, randomUUID());
  await submit(other, input(other, asset.id), 403);
  await submit(order, { ...payload, assignmentId: assignment.id }, 403);
  await submit(order, input(order, 'https://example.test/source.png'), 403);
  await submit(
    order,
    { ...payload, steps: [{ ...payload.steps[0], image: 'https://example.test/source.png' }] },
    400,
  );
  await submit(order, { ...payload, board: { ...board, shots: Array(13).fill('x') } }, 400);
  await submit(order, { ...payload, board: { ...board, unknown: 'field' } }, 400);
  await h.db.nodeRun.update({ where: { id: asset.nodeRunId }, data: { isActiveAttempt: false } });
  await submit(order, payload, 403);
  await h.db.nodeRun.update({ where: { id: asset.nodeRunId }, data: { isActiveAttempt: true } });
  await h.db.assetObject.update({ where, data: { contentType: 'image/svg+xml' } });
  await submit(order, payload, 403);
  await h.db.assetObject.update({ where, data: { contentType: 'image/png' } });
  vi.stubEnv('CAS_REFERENCE_MAX_BYTES', '1');
  await submit(order, payload, 403);
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const unsupported = {
    ...payload,
    steps: [{ ...steps[2], referenceAssetId: asset.id, resolution: '1080p' }],
  };
  expect((await submit(order, unsupported, 409)).code).toBe('GATEWAY_UNAVAILABLE');
  expect((await submit(order, { ...payload, steps: [steps[0]] }, 409)).code).toBe(
    'GATEWAY_UNAVAILABLE',
  );
  expect(await h.db.walletLedgerEntry.count()).toBe(before);
}, 30000);

it('stops a corrupt original before provider submit, rechecks ownership on rerun and settles only the replacement attempt', async () => {
  const { order, asset } = await source();
  const { tenantId, spaceId } = order;
  const payload = input(order, asset.id, 2);
  const { runId } = await submit(order, { ...payload, steps: [steps[0], ...payload.steps] });
  const nodes = await h.db.nodeRun.findMany({
    where: { workflowRunId: runId },
    orderBy: { stepIndex: 'asc' },
  });
  const consumer = h.makeConsumer();
  const run = (id: string) => consumer.execute(tenantId, id);
  await run(nodes[0]!.id);
  await run(nodes[0]!.id);
  const network = vi.spyOn(h.provider, 'submit');
  await h.db.assetObject.update({ where: { id: asset.id }, data: { sha256: '0'.repeat(64) } });
  await run(nodes[1]!.id);
  expect(network).not.toHaveBeenCalled();
  expect(await h.parentRun(runId)).toMatchObject({
    status: 'PARTIAL_SUCCEEDED',
    settledPoints: 13,
    releasedPoints: 248,
    frozenPoints: 0,
  });
  await h.db.assetObject.update({ where: { id: asset.id }, data: { sha256: asset.sha256 } });
  await h.db.workflowRun.update({
    where: { id: order.runId },
    data: { accountingFinalized: false },
  });
  const rerun = (expected: number) =>
    h.api(order.student, runs + '/' + runId + '/rerun', { spaceId }, expected, randomUUID());
  const before = await h.db.walletLedgerEntry.count();
  await rerun(403);
  expect(await h.db.walletLedgerEntry.count()).toBe(before);
  await h.db.workflowRun.update({
    where: { id: order.runId },
    data: { accountingFinalized: true },
  });
  await rerun(202);
  const replacement = await h.db.nodeRun.findFirstOrThrow({
    where: { workflowRunId: runId, stepIndex: 1, isActiveAttempt: true },
  });
  await run(replacement.id);
  await run(replacement.id);
  expect(network).toHaveBeenCalledOnce();
  expect(network.mock.calls[0]![0].params?.image).toMatch(/^data:image\/png;base64,/);
  expect(await h.parentRun(runId)).toMatchObject({
    status: 'SUCCEEDED',
    settledPoints: 261,
    frozenPoints: 0,
    intentSnapshot: { board },
  });
  await invariant(h.db, order.s);
}, 30000);

it('restricts whole-order references to the final output and checks permission again after streaming', async () => {
  const order = await h.order({ billing: 'WHOLE_ORDER', steps: [steps[0]!, steps[0]!] });
  const consumer = h.makeConsumer();
  const originals = [];
  for (const node of order.nodes) {
    await consumer.execute(order.tenantId, node.id);
    await consumer.execute(order.tenantId, node.id);
    originals.push(await h.db.assetObject.findFirstOrThrow({ where: { nodeRunId: node.id } }));
  }
  await submit(order, input(order, originals[0]!.id), 403);
  const source = originals[1]!;
  const { runId } = await submit(order, input(order, source.id));
  const fresh = await firstNode(runId);
  const raw = h.storage.openDownload.bind(h.storage);
  vi.spyOn(h.storage, 'openDownload').mockImplementationOnce(async (key, signal) => {
    const stream = await raw(key, signal);
    await h.db.nodeRun.update({
      where: { id: source.nodeRunId },
      data: { conflictDetected: true },
    });
    return stream;
  });
  const send = vi.spyOn(h.provider, 'submit');
  await consumer.execute(order.tenantId, fresh.id);
  expect(send).not.toHaveBeenCalled();
  expect(await h.parentRun(runId)).toMatchObject({
    status: 'FAILED',
    releasedPoints: 13,
    settledPoints: 0,
  });
  await invariant(h.db, order.s);
}, 30000);

it('selects only the admitted capability and bounds embedded image bytes', () => {
  const step = { ...steps[2]!, referenceAssetId: 'id', resolution: '720p', durationSeconds: 5 };
  expect(supportsGatewayStep(env, step)).toBe(true);
  expect(supportsGatewayStep(env, { ...step, durationSeconds: 10 })).toBe(false);
  expect(supportsGatewayStep(env, { ...step, quantity: 2 })).toBe(false);
  expect(supportsGatewayStep(env, { ...step, image: 'https://injected.example.test/photo' })).toBe(
    false,
  );
  expect(supportsGatewayStep({}, { modelId: 'none', quantity: 1, referenceAssetId: 'id' })).toBe(
    false,
  );
  expect(validInlineImage('data:image/png;base64,YmFk')).toBe(false);
  expect(validInlineImage('data:image/svg+xml;base64,YmFk')).toBe(false);
  expect(() => referenceLimit({ CAS_REFERENCE_MAX_BYTES: '0' })).toThrow();
});
