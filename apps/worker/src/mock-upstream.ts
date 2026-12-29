import { MockAiProviderAdapter, localTaskId } from '@campus-ai/api/worker';
import type {
  AiPollResult,
  AiProviderAdapter,
  AiSubmitReceipt,
  AiSubmitRequest,
} from '@campus-ai/shared';
import type { Redis } from 'ioredis';

// The simulated provider stores its own orders outside the worker process, just like a remote account.
export class RedisMockProvider implements AiProviderAdapter {
  readonly provider = 'mock';
  readonly idempotentSubmit = true;
  private readonly mock: MockAiProviderAdapter;
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    env: NodeJS.ProcessEnv = {},
  ) {
    this.mock = new MockAiProviderAdapter(env);
  }
  private key(id: string) {
    return this.prefix + ':mock-order:' + id;
  }
  async findByKey(request: AiSubmitRequest): Promise<AiSubmitReceipt | null> {
    const id = localTaskId('mock', request);
    const receipt = await this.redis.hget(this.key(id), 'receipt');
    return receipt ? JSON.parse(receipt) : null;
  }
  async submit(request: AiSubmitRequest) {
    const existing = await this.findByKey(request);
    if (existing) return existing;
    const receipt = await this.mock.submit(request);
    let result = await this.mock.pollTask(receipt.upstreamTaskId);
    if (result.status === 'RUNNING') result = await this.mock.pollTask(receipt.upstreamTaskId);
    if (result.status === 'SUCCEEDED')
      result.sourceExpiresAt = new Date(
        Date.parse(receipt.acceptedAt) + 24 * 60 * 60 * 1000,
      ).toISOString();
    const stored = await this.redis.eval(
      `local existing = redis.call('HGET', KEYS[1], 'receipt')
       if existing then return existing end
       redis.call('HSET', KEYS[1], 'receipt', ARGV[1], 'result', ARGV[2], 'phase', 'queued')
       return ARGV[1]`,
      1,
      this.key(receipt.upstreamTaskId),
      JSON.stringify(receipt),
      JSON.stringify(result),
    );
    return JSON.parse(String(stored)) as AiSubmitReceipt;
  }
  async pollTask(id: string): Promise<AiPollResult> {
    const value = await this.redis.eval(
      `local phase = redis.call('HGET', KEYS[1], 'phase')
       if not phase then return nil end
       if phase == 'queued' then
         redis.call('HSET', KEYS[1], 'phase', 'running')
         return 'running'
       end
       redis.call('HSET', KEYS[1], 'phase', 'reported')
       return redis.call('HGET', KEYS[1], 'result')`,
      1,
      this.key(id),
    );
    if (!value) return { upstreamTaskId: id, status: 'UNKNOWN' };
    return value === 'running'
      ? { upstreamTaskId: id, status: 'RUNNING' }
      : JSON.parse(String(value));
  }
  async cancelTask(id: string) {
    const cancelled: AiPollResult = {
      upstreamTaskId: id,
      status: 'FAILED',
      errorCode: 'CANCELLED',
      actualPoints: 0,
      receiptId: id + ':final',
    };
    const result = await this.redis.eval(
      `local phase = redis.call('HGET', KEYS[1], 'phase')
       if not phase then return 0 end
       local result = cjson.decode(redis.call('HGET', KEYS[1], 'result'))
       if phase == 'reported' or result.status == 'UNKNOWN' then
         return result.errorCode == 'CANCELLED' and 1 or 0
       end
       redis.call('HSET', KEYS[1], 'phase', 'reported', 'result', ARGV[1])
       return 1`,
      1,
      this.key(id),
      JSON.stringify(cancelled),
    );
    return { cancelled: result === 1 };
  }
}
