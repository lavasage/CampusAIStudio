/**
 * 统一 AI 模型网关适配器契约（DEC-003 要求 3）
 * 覆盖文本、图片、视频、Embedding 调用，支持异步轮询、整数成本计量、超时/限流/熔断与故障注入。
 */

import type { ModelCategory } from '../pricing.js';

export type AiGatewayProviderKind = 'mock' | 'volcengine-ark';

export type FaultInjectionMode =
  'none' | 'timeout' | 'partial_failure' | 'duplicate_callback' | 'upstream_unknown';

export interface AiSubmitRequest {
  idempotencyKey: string;
  tenantId: string;
  spaceId: string;
  taskId: string;
  modelId: string;
  category: ModelCategory | 'image' | 'video';
  prompt: string;
  /** Server-side price snapshot for one delivered unit, in whole platform points. */
  unitPricePoints?: number;
  quantity?: number;
  traceId?: string;
  params?: Record<string, unknown>;
  faultMode?: FaultInjectionMode;
}

export interface AiSubmitReceipt {
  upstreamTaskId: string;
  acceptedAt: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
}

export interface AiPollResult {
  upstreamTaskId: string;
  /** Provider-reported expiry of the source links, when known. */
  sourceExpiresAt?: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'TIMEOUT' | 'UNKNOWN';
  actualPoints?: number;
  /** Stable across duplicate notifications and polls for the same final outcome. */
  receiptId?: string;
  deliveredUnits?: AiDeliveredUnit[];
  failedUnits?: { unitId: string; errorCode: string }[];
  artifactUrls?: string[];
  errorCode?: string;
  errorMessage?: string;
}

export interface AiDeliveredUnit {
  unitId: string;
  actualPoints: number;
  artifactUrl?: string;
  text?: string;
  embedding?: number[];
}

export interface AiPollOptions {
  unitPricePoints: number;
  traceId?: string;
  category?: AiSubmitRequest['category'];
  /** A reconciliation read must obtain new provider evidence or report UNKNOWN. */
  requireFresh?: boolean;
}

export interface AiProviderAdapter {
  readonly provider: AiGatewayProviderKind;
  /** Only true for idempotency enforced by the upstream across worker processes. */
  readonly idempotentSubmit?: boolean;
  findByKey?(request: AiSubmitRequest): Promise<AiSubmitReceipt | null>;
  submit(request: AiSubmitRequest): Promise<AiSubmitReceipt>;
  /** A restarted worker may supply the integer unit price saved when it submitted a remote job. */
  pollTask(upstreamTaskId: string, snapshot?: AiPollOptions): Promise<AiPollResult>;
  cancelTask(upstreamTaskId: string): Promise<{ cancelled: boolean }>;
}
