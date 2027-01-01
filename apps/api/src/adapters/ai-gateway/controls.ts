export type GatewayErrorCode =
  | 'RATE_LIMITED'
  | 'CIRCUIT_OPEN'
  | 'REQUEST_TIMEOUT'
  | 'UPSTREAM_UNAVAILABLE'
  | 'UPSTREAM_REJECTED'
  | 'INVALID_RESPONSE';

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    readonly httpStatus?: number,
  ) {
    super(httpStatus === undefined ? code : `${code} (HTTP ${httpStatus})`);
  }

  get uncertain() {
    return (
      this.code === 'UPSTREAM_UNAVAILABLE' ||
      this.code === 'REQUEST_TIMEOUT' ||
      this.code === 'INVALID_RESPONSE'
    );
  }
}

function positiveSetting(env: NodeJS.ProcessEnv, name: string, fallback: number) {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${name}`);
  return value;
}

/** Instance-scoped request budget and consecutive upstream failure circuit. */
export class GatewayControls {
  readonly timeoutMs: number;
  private readonly maxRequests: number;
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private windowStart = Date.now();
  private requests = 0;
  private failures = 0;
  private blockedUntil = 0;

  constructor(env: NodeJS.ProcessEnv) {
    this.timeoutMs = positiveSetting(env, 'AI_GATEWAY_TIMEOUT_MS', 30_000);
    if (this.timeoutMs > 2147483647) throw new Error('Invalid AI_GATEWAY_TIMEOUT_MS');
    this.maxRequests = positiveSetting(env, 'AI_GATEWAY_REQUESTS_PER_MINUTE', 120);
    this.threshold = positiveSetting(env, 'AI_GATEWAY_FAILURE_THRESHOLD', 5);
    this.cooldownMs = positiveSetting(env, 'AI_GATEWAY_COOLDOWN_MS', 30_000);
  }

  admit() {
    const now = Date.now();
    if (now < this.blockedUntil) throw new GatewayError('CIRCUIT_OPEN');
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.requests = 0;
    }
    if (this.requests >= this.maxRequests) throw new GatewayError('RATE_LIMITED');
    this.requests++;
  }

  retryAfter(header: string | null) {
    if (!header) return;
    const now = Date.now();
    const until = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
    if (Number.isFinite(until) && until > now)
      this.blockedUntil = Math.max(this.blockedUntil, Math.min(until, now + 86_400_000));
  }

  succeeded() {
    this.failures = 0;
  }

  failed() {
    if (++this.failures >= this.threshold)
      this.blockedUntil = Math.max(this.blockedUntil, Date.now() + this.cooldownMs);
  }
}
