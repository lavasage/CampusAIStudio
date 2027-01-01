import { afterEach, expect, it, vi } from 'vitest';
import {
  resolveAiGatewayProvider,
  VolcengineArkAdapter,
} from '../src/adapters/ai-gateway/index.js';

const env = {
  NODE_ENV: 'production',
  AI_GATEWAY_PROVIDER: 'volcengine-ark',
  VOLC_ARK_API_KEY: 'fixture',
  CAS_ARK_ARTIFACT_HOSTS: 'cdn.example.com, image.example.com',
  CAS_ARK_MODELS: JSON.stringify({
    'seedream-5.5:text-to-image': 'ep-image',
    'seedance-2.0-mini:text-to-video': 'ep-video',
  }),
};
const input = {
  tenantId: 't',
  spaceId: 's',
  taskId: 'n',
  idempotencyKey: 'k',
  prompt: 'synthetic cube',
  modelId: 'seedream-5.5',
  category: 'img' as const,
};
afterEach(() => vi.useRealTimers());

it('pins API origin and requires explicit hostname entries for returned assets', () => {
  expect(resolveAiGatewayProvider(env)).toBe('volcengine-ark');
  for (const value of [
    'https://ark.cn-beijing.volces.com.evil.test/api/v3',
    'https://ark.cn-beijing.volces.com/api/v3?',
    'https://ark.cn-beijing.volces.com:444/api/v3',
    'https://127.0.0.1/api/v3',
    'https://ark.cn-beijing.volces.com/api/v3#',
    'https://ark.cn-beijing.volces.com/api/v3/../admin',
  ])
    expect(() => resolveAiGatewayProvider({ ...env, VOLC_ARK_BASE_URL: value })).toThrow(
      'VOLC_ARK_BASE_URL',
    );
  for (const value of [
    undefined,
    '',
    '*.example.com',
    'https://cdn.example.com',
    'cdn.example.com/path',
    'cdn.example.com:8888',
    'localhost',
    '169.254.169.254',
    'cdn.example.com,',
  ])
    expect(() => resolveAiGatewayProvider({ ...env, CAS_ARK_ARTIFACT_HOSTS: value })).toThrow(
      'CAS_ARK_ARTIFACT_HOSTS',
    );
});

it('checks the exact hostname of returned images before accepting synchronous receipts', async () => {
  for (const url of [
    'https://image.example.com/image?signature=a',
    'http://image.example.com/image',
    'https://cdn.example.com.other.test/image',
    'https://unsafe@image.example.com/image',
    'https://cdn.example.com:444/a',
    'data:text/plain,hello',
  ]) {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ data: [{ url }] }));
    const adapter = new VolcengineArkAdapter(env, send);
    const result = await adapter.submit(input);
    expect(result.status).toBe(
      url.startsWith('https://image.example.com/') ? 'SUCCEEDED' : 'UNKNOWN',
    );
    expect(await adapter.submit(input)).toEqual(result);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![1]!.redirect).toBe('error');
  }
});

it('suppresses requests for Retry-After and never reissues a conflicting submission', async () => {
  vi.useFakeTimers();
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '15' } }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  const adapter = new VolcengineArkAdapter(env, send);
  await expect(adapter.submit(input)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  vi.advanceTimersByTime(14999);
  await expect(adapter.submit(input)).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
  expect(send).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  const receipt = await adapter.submit(input);
  expect(receipt.status).toBe('UNKNOWN');
  expect(await adapter.submit(input)).toEqual(receipt);
  expect(send).toHaveBeenCalledTimes(2);
});

it('does not confirm a fee-free failure when a video response also contains a deliverable', async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({
        id: 'task',
        status: 'failed',
        content: { video_url: 'https://cdn.example.com/a.mp4' },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        id: 'task',
        status: 'succeeded',
        content: { video_url: 'https://other.example.com/a.mp4' },
      }),
    );
  const adapter = new VolcengineArkAdapter(env, send);
  const snapshot = { unitPricePoints: 248, category: 'vid' as const };
  expect(await adapter.pollTask('task', snapshot)).toMatchObject({
    status: 'UNKNOWN',
    errorCode: 'DISPUTED_PROVIDER_CHARGE',
  });
  expect(await adapter.pollTask('task', snapshot)).toMatchObject({
    status: 'UNKNOWN',
    errorCode: 'INVALID_RESPONSE',
  });
});
