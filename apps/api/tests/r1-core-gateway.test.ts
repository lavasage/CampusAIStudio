import { afterEach, it, expect, vi } from 'vitest';
import {
  createAiProviderAdapter,
  gatewayRoutes,
  resolveAiGatewayProvider,
  supportsGatewayStep,
  VolcengineArkAdapter,
  type Capability,
} from '../src/adapters/ai-gateway/index.js';
import { probeArk } from '../src/adapters/ai-gateway/probe.js';
import { gatewayParams } from '../src/adapters/ai-gateway/capabilities.js';

const photo = 'seedream-5.5',
  clip = 'seedance-2.0-mini';
const image = 'https://synthetic.example.test/square.png';
const env = {
  NODE_ENV: 'production',
  AI_GATEWAY_PROVIDER: 'volcengine-ark',
  VOLC_ARK_BASE_URL: 'https://ark.example.test/api/v3',
  VOLC_ARK_API_KEY: 'synthetic-only',
  CAS_ARK_MODELS: JSON.stringify({
    [photo + ':text-to-image']: { endpoint: 'ep-t2i', resolutions: ['2K'], maxQuantity: 2 },
    [photo + ':image-to-image']: 'ep-i2i',
    [clip + ':text-to-video']: { endpoint: 'ep-t2v', resolutions: ['720p'], durations: [5] },
    [clip + ':image-to-video']: 'ep-i2v',
  }),
};
it('publishes only per-mode limits, without endpoints or credentials', () => {
  const routes = gatewayRoutes(env);
  expect(routes).toEqual([
    { modelId: photo, reference: false, resolutions: ['2K'], durations: [], maxQuantity: 2 },
    { modelId: photo, reference: true, resolutions: [], durations: [], maxQuantity: 1 },
    { modelId: clip, reference: false, resolutions: ['720p'], durations: [5], maxQuantity: 1 },
    { modelId: clip, reference: true, resolutions: [], durations: [], maxQuantity: 1 },
  ]);
  expect(gatewayRoutes({ NODE_ENV: 'test' })).toBeUndefined();
});
const request = {
  tenantId: 't',
  spaceId: 's',
  taskId: 'n',
  prompt: 'a blue cube',
  idempotencyKey: 'once',
  quantity: 1,
};
afterEach(() => vi.restoreAllMocks());

it('fails closed for production, unknown providers, ambiguous real config and invalid endpoint bindings', () => {
  expect(resolveAiGatewayProvider({})).toBe('mock');
  expect(resolveAiGatewayProvider(env)).toBe('volcengine-ark');
  expect(() =>
    resolveAiGatewayProvider({ ...env, NODE_ENV: 'development', CAS_ARK_MODELS: undefined }),
  ).toThrow('CAS_ARK_MODELS');
  for (const invalid of [
    { NODE_ENV: 'production' },
    { NODE_ENV: 'production', AI_GATEWAY_PROVIDER: 'mock' },
    { AI_GATEWAY_PROVIDER: '' },
    { VOLC_ARK_API_KEY: 'synthetic' },
    { ...env, AI_GATEWAY_PROVIDER: 'mock' },
    { ...env, VOLC_ARK_API_KEY: '' },
    { ...env, CAS_ARK_MODELS: undefined },
    { ...env, CAS_ARK_MODELS: '{}' },
    { ...env, CAS_ARK_MODELS: JSON.stringify({ 'seedream-5.5:text-to-video': 'ep' }) },
    { ...env, CAS_ARK_MODELS: JSON.stringify({ 'qwen-image:text-to-image': 'ep' }) },
    { ...env, VOLC_ARK_BASE_URL: 'http://example.test' },
    { ...env, VOLC_ARK_BASE_URL: 'https://example.test?token=foo' },
  ])
    expect(() => createAiProviderAdapter(invalid)).toThrow();
});

it('keeps incompatible counts, inputs, unsupported resolutions and durations out of real submissions', async () => {
  const valid = { modelId: clip, quantity: 1, resolution: '720p', durationSeconds: 5 };
  expect(supportsGatewayStep(env, valid)).toBe(true);
  for (const step of [
    { ...valid, quantity: 2 },
    { ...valid, resolution: '4K' },
    { ...valid, durationSeconds: 7 },
    { ...valid, modelId: photo },
    { ...valid, modelId: 'none' },
    { ...valid, image },
    { modelId: photo, quantity: 1, capability: 'image-to-image' as const },
    { modelId: photo, quantity: 1, image: 'file:///foo' },
  ])
    expect(supportsGatewayStep(env, step)).toBe(false);
  expect(gatewayParams('img', { resolution: '2K' })).toEqual({ size: '2K' });
  expect(gatewayParams('vid', valid)).toEqual({ resolution: '720p', duration: 5 });
  const transport = vi.fn<typeof fetch>();
  const adapter = new VolcengineArkAdapter(env, transport);
  await expect(
    adapter.submit({
      ...request,
      modelId: clip,
      category: 'vid',
      params: { callback_url: 'https://example.test' },
    }),
  ).rejects.toMatchObject({ code: 'UPSTREAM_REJECTED' });
  expect(transport).not.toHaveBeenCalled();
});

const cases: [Capability, string, string, string | undefined][] = [
  ['text-to-image', photo, 'ep-t2i', undefined],
  ['image-to-image', photo, 'ep-i2i', image],
  ['text-to-video', clip, 'ep-t2v', undefined],
  ['image-to-video', clip, 'ep-i2v', image],
];
it.each(cases)(
  'routes %s with its own endpoint and exact image semantics',
  async (capability, modelId, endpoint, source) => {
    const video = modelId === clip;
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          video ? { id: 'video-id' } : { data: [{ url: 'https://example.test/a.png' }] },
        ),
      );
    const adapter = new VolcengineArkAdapter(env, transport);
    await adapter.submit({
      ...request,
      modelId,
      category: video ? 'vid' : 'img',
      params: { capability, image: source },
    });
    const body = JSON.parse(String(transport.mock.calls[0]![1]!.body));
    expect(body.model).toBe(endpoint);
    expect(body.capability).toBeUndefined();
    if (video) {
      expect(body.content).toEqual([
        { type: 'text', text: request.prompt },
        ...(source ? [{ type: 'image_url', image_url: { url: source }, role: 'first_frame' }] : []),
      ]);
    } else {
      expect(body.image).toBe(source);
      expect(body.prompt).toBe(request.prompt);
    }
  },
);

it('never contacts the network in dry runs or when authorization or the ceiling is missing', async () => {
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network'));
  for (const [capability, modelId, , source] of cases) {
    const settings = { ...env, CAS_ARK_PROBE_SYNTHETIC_IMAGE: source };
    expect(await probeArk(settings, modelId, capability)).toMatchObject({
      status: 'DRY_RUN',
      capability,
    });
    await expect(probeArk(settings, modelId, capability, true)).rejects.toThrow('disabled');
    await expect(
      probeArk(
        {
          ...settings,
          CAS_ARK_PROBE: 'AUTHORIZED_SINGLE_REQUEST',
          CAS_ARK_PROBE_BUDGET_POINTS: '1',
        },
        modelId,
        capability,
        true,
      ),
    ).rejects.toThrow('disabled');
  }
  expect(network).not.toHaveBeenCalled();
});
