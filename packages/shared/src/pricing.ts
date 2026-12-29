import { COPY } from './copy/index.js';
/**
 * 平台统一模型目录与点数定价基线（DEC-002：1 元 = 100 平台点数）
 * 严格约束（DEC-003）：
 *   1. 所有点数与金额均以整型表示（points 为平台整数点，listPriceCents 为人民币分），禁止浮点数计算；
 *   2. 历史任务按提交时快照价格核算，不受后续价目表更新影响。
 */

export const POINTS_PER_RMB = 100 as const;

export const SEMESTER_BUDGET_DEFAULTS = {
  totalPoolPoints: 8_000_000,
  regularPoolPoints: 6_800_000,
  reservePoolPoints: 1_200_000,
  yellowAlertPercent: 70,
  orangeAlertPercent: 90,
  circuitBreakerPercent: 98,
  /** 8,000,000 * 98 / 100 = 7,840,000（纯整数计算） */
  circuitBreakerPoints: computeCircuitBreakerPoints(8_000_000, 98),
  maxConcurrentTasksPerStudent: 2,
} as const;

export type ModelCategory = 'text' | 'img' | 'vid' | 'aud' | 'embedding';

export type ModelProviderId = 'volcengine-ark' | 'aliyun-bailian' | 'contract-pending';

export interface ModelSpec {
  id: string;
  category: ModelCategory;
  provider: ModelProviderId;
  name: string;
  /** 平台计费点数（严格整数，1 元 = 100 点） */
  points: number;
  /** 官方刊例估算（单位：人民币分，严格整数） */
  listPriceCents: number;
  unit: string;
  tier: string;
  classroomAllowed: boolean;
  requiresFinalUnlock?: boolean;
}

export const MODEL_CATALOG: readonly ModelSpec[] = [
  {
    id: 'seedream-5.5',
    category: 'img',
    provider: 'volcengine-ark',
    name: COPY.pricing['seedream-5.5'].name,
    points: 13,
    listPriceCents: 13,
    unit: COPY.pricing['seedream-5.5'].unit,
    tier: COPY.pricing['seedream-5.5'].tier,
    classroomAllowed: true,
  },
  {
    id: 'seedream-4.0',
    category: 'img',
    provider: 'volcengine-ark',
    name: COPY.pricing['seedream-4.0'].name,
    points: 20,
    listPriceCents: 20,
    unit: COPY.pricing['seedream-4.0'].unit,
    tier: COPY.pricing['seedream-4.0'].tier,
    classroomAllowed: false,
  },
  {
    id: 'qwen-image',
    category: 'img',
    provider: 'aliyun-bailian',
    name: COPY.pricing['qwen-image'].name,
    points: 20,
    listPriceCents: 20,
    unit: COPY.pricing['qwen-image'].unit,
    tier: COPY.pricing['qwen-image'].tier,
    classroomAllowed: false,
  },
  {
    id: 'libnano-pro',
    category: 'img',
    provider: 'contract-pending',
    name: COPY.pricing['libnano-pro'].name,
    points: 20,
    listPriceCents: 20,
    unit: COPY.pricing['libnano-pro'].unit,
    tier: COPY.pricing['libnano-pro'].tier,
    classroomAllowed: false,
  },
  {
    id: 'seedance-2.0-mini',
    category: 'vid',
    provider: 'volcengine-ark',
    name: COPY.pricing['seedance-2.0-mini'].name,
    points: 248,
    listPriceCents: 248,
    unit: COPY.pricing['seedance-2.0-mini'].unit,
    tier: COPY.pricing['seedance-2.0-mini'].tier,
    classroomAllowed: true,
    requiresFinalUnlock: false,
  },
  {
    id: 'seedance-2.0',
    category: 'vid',
    provider: 'volcengine-ark',
    name: COPY.pricing['seedance-2.0'].name,
    points: 497,
    listPriceCents: 497,
    unit: COPY.pricing['seedance-2.0'].unit,
    tier: COPY.pricing['seedance-2.0'].tier,
    classroomAllowed: false,
    requiresFinalUnlock: true,
  },
  {
    id: 'seedance-2.5-pro',
    category: 'vid',
    provider: 'volcengine-ark',
    name: COPY.pricing['seedance-2.5-pro'].name,
    points: 756,
    listPriceCents: 756,
    unit: COPY.pricing['seedance-2.5-pro'].unit,
    tier: COPY.pricing['seedance-2.5-pro'].tier,
    classroomAllowed: false,
    requiresFinalUnlock: true,
  },
  {
    id: 'kling-1.6',
    category: 'vid',
    provider: 'contract-pending',
    name: COPY.pricing['kling-1.6'].name,
    points: 320,
    listPriceCents: 320,
    unit: COPY.pricing['kling-1.6'].unit,
    tier: COPY.pricing['kling-1.6'].tier,
    classroomAllowed: false,
    requiresFinalUnlock: true,
  },
  {
    id: 'none',
    category: 'aud',
    provider: 'volcengine-ark',
    name: COPY.pricing['none'].name,
    points: 0,
    listPriceCents: 0,
    unit: COPY.pricing['none'].unit,
    tier: COPY.pricing['none'].tier,
    classroomAllowed: true,
  },
  {
    id: 'doubao-tts-mureka',
    category: 'aud',
    provider: 'contract-pending',
    name: COPY.pricing['doubao-tts-mureka'].name,
    points: 12,
    listPriceCents: 12,
    unit: COPY.pricing['doubao-tts-mureka'].unit,
    tier: COPY.pricing['doubao-tts-mureka'].tier,
    classroomAllowed: false,
  },
] as const;

export function assertSafeIntegerPoints(value: number, label = 'points'): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer, got: ${value}`);
  }
  return value;
}

export function sumPoints(items: readonly number[]): number {
  let total = 0;
  for (const item of items) {
    assertSafeIntegerPoints(item, 'point item');
    if (item > Number.MAX_SAFE_INTEGER - total)
      throw new RangeError('point sum exceeds the safe integer range');
    total += item;
  }
  return total;
}

export function computeCircuitBreakerPoints(totalPoolPoints: number, percent = 98): number {
  assertSafeIntegerPoints(totalPoolPoints, 'totalPoolPoints');
  assertSafeIntegerPoints(percent, 'percent');
  const points = (BigInt(totalPoolPoints) * BigInt(percent)) / 100n;
  if (points > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('circuit breaker points exceed the safe integer range');
  return Number(points);
}
