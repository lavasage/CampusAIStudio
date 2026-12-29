import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  POINTS_PER_RMB,
  type AiPollResult,
  type AiProviderAdapter,
  type AiSubmitRequest,
} from '@campus-ai/shared';
import { createAiProviderAdapter, MockAiProviderAdapter } from './index.js';

const input: AiSubmitRequest = {
  tenantId: 'school',
  spaceId: 'class',
  taskId: 'work',
  idempotencyKey: 'attempt-1',
  category: 'image',
  modelId: 'seedream-5.5',
  prompt: 'A courtyard',
};

async function finish(adapter: AiProviderAdapter, request: AiSubmitRequest) {
  const receipt = await adapter.submit(request);
  expect(receipt.status).toBe('QUEUED');
  expect(await adapter.pollTask(receipt.upstreamTaskId)).toEqual({
    upstreamTaskId: receipt.upstreamTaskId,
    status: 'RUNNING',
  });
  return adapter.pollTask(receipt.upstreamTaskId);
}

afterEach(() => vi.useRealTimers());

describe('deterministic AI provider', () => {
  it.each([
    ['text', 'mock-text', 1, 'text'],
    ['image', 'seedream-5.5', 13, 'artifactUrl'],
    ['img', 'seedream-5.5', 13, 'artifactUrl'],
    ['video', 'seedance-2.0-mini', 248, 'artifactUrl'],
    ['vid', 'seedance-2.0-mini', 248, 'artifactUrl'],
    ['embedding', 'mock-embedding', 1, 'embedding'],
  ] as const)(
    'completes %s with its output and integer unit price',
    async (category, modelId, price, output) => {
      expect(POINTS_PER_RMB).toBe(100);
      const adapter = createAiProviderAdapter({});
      const result = await finish(adapter, { ...input, category, modelId });
      expect(result).toMatchObject({
        status: 'SUCCEEDED',
        actualPoints: price,
        failedUnits: [],
        deliveredUnits: [{ actualPoints: price }],
      });
      expect(Number.isSafeInteger(result.actualPoints)).toBe(true);
      expect(result.deliveredUnits![0]).toHaveProperty(output);
      expect(await adapter.pollTask(result.upstreamTaskId)).toEqual(result);
    },
  );

  it('produces a confirmed polling timeout that stays terminal on replay', async () => {
    const adapter = createAiProviderAdapter({
      AI_GATEWAY_PROVIDER: 'mock',
      AI_MOCK_FAULT_MODE: 'timeout',
    });
    const result = await finish(adapter, input);
    expect(result).toMatchObject({
      status: 'TIMEOUT',
      errorCode: 'UPSTREAM_EXPIRED',
      actualPoints: 0,
    });
    expect(await adapter.pollTask(result.upstreamTaskId)).toEqual(result);
    expect(await adapter.cancelTask(result.upstreamTaskId)).toEqual({ cancelled: false });
  });

  it('only meters delivered steps, preserving their identities and the failed last step', async () => {
    const result = await finish(new MockAiProviderAdapter(), {
      ...input,
      faultMode: 'partial_failure',
    });
    const id = result.upstreamTaskId;
    expect(result).toMatchObject({
      status: 'FAILED',
      errorCode: 'PARTIAL_FAILURE',
      actualPoints: 26,
      deliveredUnits: [
        { unitId: `${id}:1`, actualPoints: 13 },
        { unitId: `${id}:2`, actualPoints: 13 },
      ],
      failedUnits: [{ unitId: `${id}:3`, errorCode: 'STEP_FAILED' }],
    });
    expect(result.artifactUrls).toEqual(result.deliveredUnits!.map((unit) => unit.artifactUrl));
  });

  it.each([
    ['none', 1],
    ['duplicate_callback', 2],
  ] as const)(
    'delivers %s notifications with a single immutable settlement identity',
    async (mode, deliveries) => {
      const received: AiPollResult[] = [];
      const applied = new Map<string, number>();
      const adapter = createAiProviderAdapter(
        { AI_MOCK_FAULT_MODE: mode },
        {
          onCallback: (receipt) => {
            received.push(structuredClone(receipt));
            applied.set(receipt.receiptId!, receipt.actualPoints!);
            receipt.actualPoints = 999;
          },
        },
      );
      const result = await finish(adapter, input);
      expect(received).toEqual(Array.from({ length: deliveries }, () => result));
      expect(result.receiptId).toBeTruthy();
      expect([...applied.values()]).toEqual([13]);
      expect((await adapter.submit(input)).upstreamTaskId).toBe(result.upstreamTaskId);
      expect(await adapter.pollTask(result.upstreamTaskId)).toEqual(result);
      expect(received).toHaveLength(deliveries);
    },
  );

  it('keeps unknown upstream work unresolved with no release or charge evidence', async () => {
    const adapter = new MockAiProviderAdapter();
    const result = await finish(adapter, { ...input, faultMode: 'upstream_unknown' });
    expect(result).toEqual({
      upstreamTaskId: result.upstreamTaskId,
      status: 'UNKNOWN',
      errorCode: 'UPSTREAM_UNKNOWN',
    });
    expect(await adapter.cancelTask(result.upstreamTaskId)).toEqual({ cancelled: false });
    expect(await adapter.pollTask(result.upstreamTaskId)).toEqual(result);
    expect((await adapter.pollTask('unrecognized')).status).toBe('UNKNOWN');
  });

  it('coalesces concurrent retries, snapshots authorized prices and isolates tenant/space keys', async () => {
    const adapter = new MockAiProviderAdapter();
    const request = { ...input, unitPricePoints: 17 };
    const first = adapter.submit(request);
    const second = adapter.submit({ ...request });
    request.unitPricePoints = 2;
    const original = await first;
    expect(await second).toEqual(original);
    await expect(adapter.submit(request)).rejects.toThrow('Conflicting idempotency key');
    const otherSchool = await adapter.submit({ ...request, tenantId: 'other' });
    const otherSpace = await adapter.submit({ ...request, spaceId: 'other' });
    expect(new Set([original, otherSchool, otherSpace].map((r) => r.upstreamTaskId)).size).toBe(3);
    await adapter.pollTask(original.upstreamTaskId);
    expect((await adapter.pollTask(original.upstreamTaskId)).actualPoints).toBe(17);
  });

  it('rejects fractional, negative, unsafe and overflowing costs before accepting work', async () => {
    const adapter = new MockAiProviderAdapter();
    for (const unitPricePoints of [0.1, -1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(adapter.submit({ ...input, unitPricePoints })).rejects.toThrow(RangeError);
    }
    await expect(
      adapter.submit({
        ...input,
        faultMode: 'partial_failure',
        unitPricePoints: Number.MAX_SAFE_INTEGER,
      }),
    ).rejects.toThrow(RangeError);
    expect((await finish(adapter, { ...input, unitPricePoints: 0 })).actualPoints).toBe(0);
  });

  it('rate-limits new work but allows idempotent replays, then reopens the next window', async () => {
    vi.useFakeTimers();
    const adapter = new MockAiProviderAdapter({ AI_GATEWAY_REQUESTS_PER_MINUTE: '1' });
    const original = await adapter.submit(input);
    expect(await adapter.submit(input)).toEqual(original);
    const other = { ...input, idempotencyKey: 'second' };
    await expect(adapter.submit(other)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    vi.advanceTimersByTime(60_000);
    expect((await adapter.submit(other)).status).toBe('QUEUED');
  });

  it('opens the circuit after consecutive failures and accepts new work after cooldown', async () => {
    vi.useFakeTimers();
    const adapter = new MockAiProviderAdapter({
      AI_GATEWAY_FAILURE_THRESHOLD: '2',
      AI_GATEWAY_COOLDOWN_MS: '100',
    });
    await finish(adapter, { ...input, faultMode: 'timeout' });
    await finish(adapter, { ...input, idempotencyKey: 'second', faultMode: 'upstream_unknown' });
    const next = { ...input, idempotencyKey: 'third' };
    vi.advanceTimersByTime(99);
    await expect(adapter.submit(next)).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
    vi.advanceTimersByTime(1);
    expect((await finish(adapter, next)).status).toBe('SUCCEEDED');
  });

  it('allows per-request override, rejects invalid configuration and replays cancellation', async () => {
    expect(() => createAiProviderAdapter({ AI_GATEWAY_PROVIDER: 'other' })).toThrow(
      'AI_GATEWAY_PROVIDER',
    );
    expect(() => new MockAiProviderAdapter({ AI_MOCK_FAULT_MODE: 'typo' })).toThrow('fault mode');
    expect(() => new MockAiProviderAdapter({ AI_GATEWAY_TIMEOUT_MS: '0' })).toThrow('TIMEOUT_MS');
    const adapter = new MockAiProviderAdapter({ AI_MOCK_FAULT_MODE: 'timeout' });
    expect((await finish(adapter, { ...input, faultMode: 'none' })).status).toBe('SUCCEEDED');
    const { upstreamTaskId } = await adapter.submit({ ...input, idempotencyKey: 'cancel' });
    expect(await adapter.cancelTask(upstreamTaskId)).toEqual({ cancelled: true });
    expect(await adapter.cancelTask(upstreamTaskId)).toEqual({ cancelled: true });
    expect(await adapter.pollTask(upstreamTaskId)).toMatchObject({
      status: 'FAILED',
      errorCode: 'CANCELLED',
      actualPoints: 0,
    });
  });
});
