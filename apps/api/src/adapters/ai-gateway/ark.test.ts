import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiSubmitRequest } from '@campus-ai/shared';
import { createAiProviderAdapter, VolcengineArkAdapter } from './index.js';

const env = {
  VOLC_ARK_API_KEY: 'ark-test-only',
  VOLC_ARK_BASE_URL: 'https://ark.example.test/api/v3/',
};
const input: AiSubmitRequest = {
  idempotencyKey: 'submission',
  tenantId: 'school',
  spaceId: 'class',
  taskId: 'task',
  modelId: 'ep-test',
  category: 'video',
  prompt: 'A courtyard',
  unitPricePoints: 13,
};

function fixture(settings: NodeJS.ProcessEnv = {}) {
  const fetcher = vi.fn<typeof fetch>();
  return { fetcher, adapter: new VolcengineArkAdapter({ ...env, ...settings }, fetcher) };
}

afterEach(() => vi.useRealTimers());

describe('Ark HTTP adapter', () => {
  it('collects two priced image units and preserves uncertainty if the second request fails', async () => {
    for (const success of [true, false]) {
      const { adapter, fetcher } = fixture();
      fetcher
        .mockResolvedValueOnce(Response.json({ data: [{ url: 'https://cdn.example/a.png' }] }))
        .mockResolvedValueOnce(
          success
            ? Response.json({ data: [{ url: 'https://cdn.example/b.png' }] })
            : new Response(null, { status: 429 }),
        );
      const request = {
        ...input,
        category: 'image' as const,
        quantity: 2,
        traceId: 'material-pair',
      };
      const receipt = await adapter.submit(request);
      const result = await adapter.pollTask(receipt.upstreamTaskId);
      expect(result.status).toBe(success ? 'SUCCEEDED' : 'UNKNOWN');
      if (success) {
        expect(result.actualPoints).toBe(26);
        expect(result.deliveredUnits).toHaveLength(2);
      }
      expect(await adapter.submit(request)).toEqual(receipt);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(
        fetcher.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-trace-id')),
      ).toEqual(['material-pair', 'material-pair']);
    }
  });
  it('preserves a confirmed delivery when an older running poll completes later', async () => {
    const { adapter, fetcher } = fixture();
    const id = 'racing-video';
    let finishOlder!: (response: Response) => void;
    fetcher
      .mockResolvedValueOnce(Response.json({ id }))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishOlder = resolve;
          }),
      )
      .mockResolvedValueOnce(
        Response.json({
          id,
          status: 'succeeded',
          content: { video_url: 'https://cdn.example/done.mp4' },
        }),
      );
    await adapter.submit(input);
    const older = adapter.pollTask(id);
    const delivered = await adapter.pollTask(id);
    expect(delivered.status).toBe('SUCCEEDED');
    finishOlder(Response.json({ id, status: 'running' }));
    expect(await older).toEqual(delivered);
    expect(await adapter.pollTask(id)).toEqual(delivered);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('recovers a remote video after a worker restart using its submitted price snapshot', async () => {
    const submitter = fixture();
    const id = 'remote-video';
    submitter.fetcher.mockResolvedValueOnce(Response.json({ id }));
    const receipt = await submitter.adapter.submit(input);
    const restarted = fixture();
    const remote = {
      id,
      status: 'succeeded',
      content: { video_url: 'https://cdn.example/recovered.mp4' },
    };
    restarted.fetcher
      .mockResolvedValueOnce(Response.json(remote))
      .mockResolvedValueOnce(Response.json(remote));
    expect(await restarted.adapter.pollTask(receipt.upstreamTaskId)).toEqual({
      upstreamTaskId: id,
      status: 'UNKNOWN',
      errorCode: 'PRICE_SNAPSHOT_REQUIRED',
    });
    expect(await restarted.adapter.pollTask(id, { unitPricePoints: 7 })).toMatchObject({
      status: 'SUCCEEDED',
      actualPoints: 7,
    });
    await expect(restarted.adapter.pollTask(id, { unitPricePoints: 8 })).rejects.toThrow(
      'Conflicting task price',
    );
    expect(restarted.fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
  });
  it('requires a server key, rejects unpriced work before network I/O and keeps the key private', async () => {
    expect(() => createAiProviderAdapter({ AI_GATEWAY_PROVIDER: 'volcengine-ark' })).toThrow(
      'VOLC_ARK_API_KEY',
    );
    expect(
      createAiProviderAdapter({ ...env, AI_GATEWAY_PROVIDER: 'volcengine-ark' }).provider,
    ).toBe('volcengine-ark');
    const { adapter, fetcher } = fixture();
    await expect(adapter.submit({ ...input, unitPricePoints: undefined })).rejects.toThrow(
      'price snapshot',
    );
    await expect(adapter.submit({ ...input, unitPricePoints: 0.5 })).rejects.toThrow(RangeError);
    expect(fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(adapter)).not.toContain(env.VOLC_ARK_API_KEY);
  });

  it.each([
    {
      category: 'text',
      path: 'chat/completions',
      body: { messages: [{ role: 'user', content: input.prompt }], stream: false },
      raw: { id: 'chat-1', choices: [{ message: { content: 'answer' } }] },
      unit: { text: 'answer' },
    },
    {
      category: 'embedding',
      path: 'embeddings',
      body: { input: [input.prompt], encoding_format: 'float' },
      raw: { data: [{ embedding: [0.25, -0.5] }] },
      unit: { embedding: [0.25, -0.5] },
    },
    {
      category: 'image',
      path: 'images/generations',
      body: { prompt: input.prompt, response_format: 'url' },
      raw: { data: [{ url: 'https://cdn.example/a.png' }] },
      unit: { artifactUrl: 'https://cdn.example/a.png' },
    },
  ] as const)(
    'adapts synchronous $category output to the polling contract',
    async ({ category, path, body, raw, unit }) => {
      const { adapter, fetcher } = fixture();
      fetcher.mockResolvedValueOnce(Response.json(raw));
      const request = { ...input, category, params: { model: 'overridden' } };
      const [first, second] = await Promise.all([adapter.submit(request), adapter.submit(request)]);
      expect(first).toEqual(second);
      expect(first.status).toBe('SUCCEEDED');
      const [url, init] = fetcher.mock.calls[0]!;
      expect(url).toBe(`https://ark.example.test/api/v3/${path}`);
      expect(init).toMatchObject({
        method: 'POST',
        headers: { Authorization: 'Bearer ark-test-only' },
        redirect: 'error',
      });
      expect(JSON.parse(String(init?.body))).toMatchObject({ ...body, model: input.modelId });
      const result = await adapter.pollTask(first.upstreamTaskId);
      expect(result).toMatchObject({
        status: 'SUCCEEDED',
        actualPoints: 13,
        deliveredUnits: [{ ...unit, actualPoints: 13 }],
      });
      expect((await adapter.cancelTask(first.upstreamTaskId)).cancelled).toBe(false);
      expect(
        await adapter.pollTask(first.upstreamTaskId, {
          unitPricePoints: 13,
          category,
          requireFresh: true,
        }),
      ).toMatchObject({ status: 'UNKNOWN', errorCode: 'NO_REMOTE_QUERY' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves successful images when a group contains an error', async () => {
    const { adapter, fetcher } = fixture();
    fetcher.mockResolvedValueOnce(
      Response.json({
        data: [{ url: 'https://cdn.example/ok' }, { error: { code: 'GenerateFailed' } }],
      }),
    );
    const receipt = await adapter.submit({
      ...input,
      category: 'img',
      modelId: 'seedream-5.5',
      unitPricePoints: undefined,
    });
    expect(receipt.status).toBe('FAILED');
    expect(await adapter.pollTask(receipt.upstreamTaskId)).toMatchObject({
      status: 'FAILED',
      errorCode: 'PARTIAL_FAILURE',
      actualPoints: 13,
      deliveredUnits: [{ actualPoints: 13 }],
      failedUnits: [{ errorCode: 'IMAGE_GENERATION_FAILED' }],
    });
  });

  it('creates and polls video jobs, reconciling unknown states before reporting a real delivery', async () => {
    const { adapter, fetcher } = fixture();
    const id = 'task-7';
    fetcher
      .mockResolvedValueOnce(Response.json({ id }))
      .mockResolvedValueOnce(Response.json({ id, status: 'running' }))
      .mockResolvedValueOnce(Response.json({ id, status: 'unrecognized' }))
      .mockResolvedValueOnce(Response.json({ id, status: 'succeeded' }))
      .mockResolvedValueOnce(Response.json({ id: 'wrong-id', status: 'failed' }))
      .mockResolvedValueOnce(
        Response.json({
          id,
          status: 'succeeded',
          content: { video_url: 'https://cdn.example/a.mp4' },
        }),
      );
    const receipt = await adapter.submit({ ...input, category: 'vid', params: { duration: 5 } });
    expect(receipt).toMatchObject({ upstreamTaskId: id, status: 'QUEUED' });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toEqual({
      model: input.modelId,
      duration: 5,
      content: [{ type: 'text', text: input.prompt }],
    });
    expect((await adapter.pollTask(id)).status).toBe('RUNNING');
    for (const code of ['UPSTREAM_UNKNOWN', 'INVALID_RESPONSE', 'INVALID_RESPONSE']) {
      expect(await adapter.pollTask(id)).toEqual({
        upstreamTaskId: id,
        status: 'UNKNOWN',
        errorCode: code,
      });
    }
    const final = await adapter.pollTask(id);
    expect(final).toMatchObject({
      status: 'SUCCEEDED',
      actualPoints: 13,
      artifactUrls: ['https://cdn.example/a.mp4'],
    });
    expect(await adapter.pollTask(id)).toEqual(final);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(fetcher.mock.calls[0]![0]).toBe(
      'https://ark.example.test/api/v3/contents/generations/tasks',
    );
    expect(
      fetcher.mock.calls
        .slice(1)
        .every(
          ([url, init]) =>
            url === `https://ark.example.test/api/v3/contents/generations/tasks/${id}` &&
            init?.method === 'GET',
        ),
    ).toBe(true);
  });

  it.each([
    ['expired', 'TIMEOUT', 'UPSTREAM_EXPIRED'],
    ['failed', 'FAILED', 'UPSTREAM_FAILED'],
  ])('translates confirmed video status %s', async (status, expected, errorCode) => {
    const { adapter, fetcher } = fixture();
    fetcher
      .mockResolvedValueOnce(Response.json({ id: 'v' }))
      .mockResolvedValueOnce(Response.json({ id: 'v', status }));
    await adapter.submit(input);
    expect(await adapter.pollTask('v')).toMatchObject({
      status: expected,
      errorCode,
      actualPoints: 0,
    });
  });

  it.each(['cancelled', 'missing'])(
    'requires observable cancellation after DELETE (%s)',
    async (later) => {
      const { adapter, fetcher } = fixture();
      fetcher
        .mockResolvedValueOnce(Response.json({ id: 'v' }))
        .mockResolvedValueOnce(Response.json({ id: 'v', status: 'queued' }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(
          later === 'cancelled'
            ? Response.json({ id: 'v', status: 'cancelled' })
            : new Response(null, { status: 404 }),
        );
      await adapter.submit(input);
      expect(await adapter.cancelTask('v')).toEqual({ cancelled: later === 'cancelled' });
      expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual([
        'POST',
        'GET',
        'DELETE',
        'GET',
      ]);
    },
  );

  it('aborts a stalled POST, retains its ambiguous receipt, and blocks new work until circuit cooldown', async () => {
    vi.useFakeTimers();
    const { adapter, fetcher } = fixture({
      AI_GATEWAY_TIMEOUT_MS: '10',
      AI_GATEWAY_FAILURE_THRESHOLD: '1',
      AI_GATEWAY_COOLDOWN_MS: '40',
    });
    fetcher.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error('transport aborted')), {
            once: true,
          });
        }),
    );
    const pending = adapter.submit(input);
    await vi.advanceTimersByTimeAsync(10);
    const receipt = await pending;
    expect(receipt.status).toBe('UNKNOWN');
    expect(await adapter.pollTask(receipt.upstreamTaskId)).toEqual({
      upstreamTaskId: receipt.upstreamTaskId,
      status: 'UNKNOWN',
      errorCode: 'REQUEST_TIMEOUT',
    });
    expect(await adapter.submit(input)).toEqual(receipt);
    const next = { ...input, idempotencyKey: 'next' };
    await expect(adapter.submit(next)).rejects.toMatchObject({ code: 'CIRCUIT_OPEN' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(40);
    fetcher.mockResolvedValueOnce(Response.json({ id: 'recovered' }));
    expect((await adapter.submit(next)).upstreamTaskId).toBe('recovered');
  });

  it('returns sanitized rejection/429 errors and allows retry of explicitly rejected submissions', async () => {
    const { adapter, fetcher } = fixture();
    fetcher
      .mockResolvedValueOnce(new Response(env.VOLC_ARK_API_KEY, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ id: 'accepted' }));
    await expect(adapter.submit(input)).rejects.toMatchObject({
      code: 'UPSTREAM_REJECTED',
      httpStatus: 401,
      message: 'UPSTREAM_REJECTED (HTTP 401)',
    });
    await expect(adapter.submit(input)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      httpStatus: 429,
    });
    expect((await adapter.submit(input)).upstreamTaskId).toBe('accepted');
  });

  it('keeps 5xx and broken response bodies inconclusive', async () => {
    const { adapter, fetcher } = fixture();
    fetcher
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response('invalid json'));
    for (const code of ['UPSTREAM_UNAVAILABLE', 'INVALID_RESPONSE']) {
      const receipt = await adapter.submit({ ...input, idempotencyKey: code });
      expect(await adapter.pollTask(receipt.upstreamTaskId)).toEqual({
        upstreamTaskId: receipt.upstreamTaskId,
        status: 'UNKNOWN',
        errorCode: code,
      });
    }
  });
});
