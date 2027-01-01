import { arkOrigins, allowedArkArtifact } from './origins.js';
import { configuredModels, resolveArkRequest } from './capabilities.js';
import { z } from 'zod';
import { assertSafeIntegerPoints } from '@campus-ai/shared';
import type {
  AiPollResult,
  AiPollOptions,
  AiProviderAdapter,
  AiSubmitRequest,
  AiSubmitReceipt,
} from '@campus-ai/shared';
import { GatewayControls, GatewayError } from './controls.js';
import {
  completedTask,
  localTaskId,
  modality,
  Submissions,
  unitPrice,
  unknownTask,
  type UnitOutput,
} from './tasks.js';

const idSchema = z.object({ id: z.string().regex(/^(?!\.{1,2}$)[A-Za-z0-9_:.~-]{1,160}$/) });
const chatSchema = z.object({
  id: z.string().min(1),
  choices: z.array(z.object({ message: z.object({ content: z.string().min(1) }) })).nonempty(),
});
const imageSchema = z.object({
  data: z
    .array(z.union([z.object({ url: z.string().url() }), z.object({ error: z.object({}) })]))
    .nonempty(),
});
const embeddingSchema = z.object({
  id: z.string().min(1).optional(),
  data: z.array(z.object({ embedding: z.array(z.number().finite()).nonempty() })).nonempty(),
});
const videoSchema = idSchema.extend({
  status: z.string(),
  content: z.object({ video_url: z.string().url().optional() }).nullish(),
});
const videoPath = 'contents/generations/tasks';

function videoTaskPath(id: string) {
  if (!id || id === '.' || id === '..') throw new Error('Invalid Ark task ID');
  return `${videoPath}/${encodeURIComponent(id)}`;
}

function videoResult(data: unknown, id: string, points?: number): AiPollResult {
  const task = videoSchema.parse(data);
  if (task.id !== id) throw new GatewayError('INVALID_RESPONSE');
  // An apparent failure carrying a deliverable is not proof of zero charge.
  if (task.content?.video_url && task.status !== 'succeeded')
    return unknownTask(id, 'DISPUTED_PROVIDER_CHARGE');
  switch (task.status) {
    case 'queued':
      return { upstreamTaskId: id, status: 'QUEUED' };
    case 'running':
      return { upstreamTaskId: id, status: 'RUNNING' };
    case 'succeeded': {
      if (!task.content?.video_url) throw new GatewayError('INVALID_RESPONSE');
      if (points === undefined) return unknownTask(id, 'PRICE_SNAPSHOT_REQUIRED');
      return completedTask(id, points, [{ artifactUrl: task.content.video_url }]);
    }
    case 'expired':
      return {
        upstreamTaskId: id,
        receiptId: `${id}:final`,
        status: 'TIMEOUT',
        errorCode: 'UPSTREAM_EXPIRED',
        actualPoints: 0,
      };
    case 'cancelled':
      return completedTask(id, 0, [{ errorCode: 'CANCELLED' }]);
    case 'failed':
      return completedTask(id, 0, [{ errorCode: 'UPSTREAM_FAILED' }]);
    default:
      return unknownTask(id);
  }
}

function httpError(status: number) {
  if (status === 409 || status === 425) return new GatewayError('UPSTREAM_UNAVAILABLE', status);
  if (status === 429) return new GatewayError('RATE_LIMITED', status);
  if (status === 408 || status === 504) return new GatewayError('REQUEST_TIMEOUT', status);
  return new GatewayError(status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_REJECTED', status);
}

export function validateArkConfig(env: NodeJS.ProcessEnv) {
  const apiKey = env.VOLC_ARK_API_KEY?.trim();
  if (!apiKey) throw new Error('VOLC_ARK_API_KEY is required on the server');
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error('Invalid VOLC_ARK_API_KEY');
  return { apiKey, ...arkOrigins(env) };
}

export class VolcengineArkAdapter implements AiProviderAdapter {
  readonly provider = 'volcengine-ark';
  readonly #apiKey: string;
  private readonly models?: ReturnType<typeof configuredModels>;
  private readonly baseUrl: string;
  private readonly hosts?: ReadonlySet<string>;
  private readonly controls: GatewayControls;
  private readonly submissions = new Submissions();
  private readonly tasks = new Map<
    string,
    { points?: number; submissionResult?: AiPollResult; result?: AiPollResult }
  >();

  private readonly fetcher: typeof fetch;
  constructor(env: NodeJS.ProcessEnv, fetcher?: typeof fetch) {
    this.fetcher = fetcher ?? fetch;
    const { apiKey, baseUrl, hosts } = validateArkConfig(env);
    this.hosts = hosts;
    this.#apiKey = apiKey;
    this.baseUrl = baseUrl;
    if (
      env.AI_GATEWAY_PROVIDER !== undefined ||
      env.NODE_ENV === 'production' ||
      env.CAS_ARK_MODELS !== undefined ||
      !fetcher
    )
      this.models = configuredModels(env);
    this.controls = new GatewayControls(env);
  }

  private async request<T>(
    method: string,
    path: string,
    body: unknown,
    decode: (data: unknown) => T,
    traceId?: string,
  ): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    this.controls.admit();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.controls.timeoutMs);
    try {
      const response = await this.fetcher(`${this.baseUrl}/${path}`, {
        method,
        redirect: 'error',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          'Content-Type': 'application/json',
          ...(traceId && { 'x-trace-id': traceId }),
        },
        body: payload,
      });
      if (!response.ok) {
        if (response.status === 429) this.controls.retryAfter(response.headers.get('retry-after'));
        await response.body?.cancel();
        throw httpError(response.status);
      }
      const text = await response.text();
      const result = decode(text ? JSON.parse(text) : undefined);
      this.controls.succeeded();
      return result;
    } catch (cause) {
      let error: GatewayError;
      if (controller.signal.aborted) error = new GatewayError('REQUEST_TIMEOUT');
      else if (cause instanceof GatewayError) error = cause;
      else if (
        cause instanceof SyntaxError ||
        cause instanceof z.ZodError ||
        cause instanceof RangeError
      )
        error = new GatewayError('INVALID_RESPONSE');
      else error = new GatewayError('UPSTREAM_UNAVAILABLE');
      if (error.uncertain) this.controls.failed();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private artifact(value: string) {
    if (this.hosts && !allowedArkArtifact(this.hosts, value))
      throw new GatewayError('INVALID_RESPONSE');
    return value;
  }

  submit(input: AiSubmitRequest) {
    return this.submissions.submit(input, (request) => this.submitOnce(request));
  }

  private async submitOnce(request: AiSubmitRequest): Promise<AiSubmitReceipt> {
    const kind = modality(request.category);
    const points = unitPrice(request);
    const { prompt } = request;
    const { model, image, params } = resolveArkRequest(request, this.models);
    const acceptedAt = new Date().toISOString();
    let id = localTaskId('ark', request);
    let result: ReturnType<typeof completedTask> | ReturnType<typeof unknownTask>;
    try {
      switch (kind) {
        case 'video':
          id = await this.request(
            'POST',
            videoPath,
            {
              ...params,
              model,
              content: [
                { type: 'text', text: prompt },
                ...(image
                  ? [{ type: 'image_url', image_url: { url: image }, role: 'first_frame' }]
                  : []),
              ],
            },
            (data) => idSchema.parse(data).id,
            request.traceId,
          );
          this.tasks.set(id, { points });
          return { upstreamTaskId: id, acceptedAt, status: 'QUEUED' };
        case 'text':
          result = await this.request(
            'POST',
            'chat/completions',
            {
              ...params,
              model,
              messages: [{ role: 'user', content: prompt }],
              stream: false,
            },
            (data) => {
              const chat = chatSchema.parse(data);
              return completedTask(
                chat.id,
                points,
                chat.choices.map((choice) => ({ text: choice.message.content })),
              );
            },
            request.traceId,
          );
          break;
        case 'image': {
          const outputs: UnitOutput[] = [];
          const quantity = request.quantity ?? 1;
          if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100)
            throw new RangeError('Invalid delivery quantity');
          while (outputs.length < quantity) {
            let batch: UnitOutput[];
            try {
              batch = await this.request(
                'POST',
                'images/generations',
                {
                  ...params,
                  model,
                  prompt,
                  image,
                  response_format: 'url',
                  stream: false,
                },
                (data) =>
                  imageSchema
                    .parse(data)
                    .data.map((item) =>
                      'url' in item
                        ? { artifactUrl: this.artifact(item.url) }
                        : { errorCode: 'IMAGE_GENERATION_FAILED' },
                    ),
                request.traceId,
              );
            } catch (error) {
              // A later rejection cannot certify that the earlier image orders were never accepted.
              if (outputs.length) throw new GatewayError('UPSTREAM_UNAVAILABLE');
              throw error;
            }
            outputs.push(...batch);
            if (batch.some((unit) => 'errorCode' in unit)) break;
          }
          result = completedTask(id, points, outputs);
          break;
        }
        case 'embedding':
          result = await this.request(
            'POST',
            'embeddings',
            {
              ...params,
              model,
              input: [prompt],
              encoding_format: 'float',
            },
            (data) => {
              const embeddings = embeddingSchema.parse(data);
              return completedTask(
                embeddings.id ?? id,
                points,
                embeddings.data.map(({ embedding }) => ({ embedding })),
              );
            },
            request.traceId,
          );
          break;
      }
    } catch (error) {
      if (!(error instanceof GatewayError) || !error.uncertain) throw error;
      // The POST may already have incurred a charge. A replay must not submit a second job.
      result = unknownTask(id, error.code);
    }
    this.tasks.set(result.upstreamTaskId, { points, submissionResult: result });
    return { upstreamTaskId: result.upstreamTaskId, acceptedAt, status: result.status };
  }

  async pollTask(upstreamTaskId: string, snapshot?: AiPollOptions): Promise<AiPollResult> {
    let task = this.tasks.get(upstreamTaskId) ?? {};
    if (snapshot) {
      const points = assertSafeIntegerPoints(snapshot.unitPricePoints, 'unitPricePoints');
      if (task.points !== undefined && task.points !== points)
        throw new Error('Conflicting task price snapshot');
      task.points = points;
    }
    if (task.submissionResult || (snapshot?.category && modality(snapshot.category) !== 'video'))
      return task.submissionResult && !snapshot?.requireFresh
        ? structuredClone(task.submissionResult)
        : unknownTask(upstreamTaskId, 'NO_REMOTE_QUERY');
    // Detach older in-flight polls as well as their cached result. They can only update their own entry.
    if (snapshot?.requireFresh) task = { points: task.points };
    this.tasks.set(upstreamTaskId, task);
    if (task.result) return structuredClone(task.result);
    const path = videoTaskPath(upstreamTaskId);
    let result: AiPollResult;
    try {
      result = await this.request(
        'GET',
        path,
        undefined,
        (data) => {
          const response = videoResult(data, upstreamTaskId, task.points);
          for (const url of response.artifactUrls ?? []) this.artifact(url);
          return response;
        },
        snapshot?.traceId,
      );
    } catch (error) {
      if (!(error instanceof GatewayError) || (!error.uncertain && error.httpStatus !== 404))
        throw error;
      result = unknownTask(upstreamTaskId, error.code);
    }
    // An older concurrent poll must never reverse an observed final outcome.
    if (!snapshot?.requireFresh && task.result) return structuredClone(task.result);
    if (['SUCCEEDED', 'FAILED', 'TIMEOUT'].includes(result.status)) {
      task.result = result;
    }
    return structuredClone(result);
  }

  async cancelTask(upstreamTaskId: string) {
    const current = await this.pollTask(upstreamTaskId);
    if (current.status !== 'QUEUED') return { cancelled: current.errorCode === 'CANCELLED' };
    const path = videoTaskPath(upstreamTaskId);
    await this.request('DELETE', path, undefined, () => undefined);
    // Ark DELETE can also remove a finished record. Only a confirmed cancellation releases a hold.
    const confirmed = await this.pollTask(upstreamTaskId);
    return { cancelled: confirmed.errorCode === 'CANCELLED' };
  }
}
