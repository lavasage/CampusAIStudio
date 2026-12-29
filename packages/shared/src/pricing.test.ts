import { describe, expect, it } from 'vitest';
import {
  MODEL_CATALOG,
  POINTS_PER_RMB,
  SEMESTER_BUDGET_DEFAULTS,
  assertSafeIntegerPoints,
  computeCircuitBreakerPoints,
  sumPoints,
} from './pricing.js';

describe('pricing baseline (DEC-002: 1 RMB = 100 points, integer-only)', () => {
  it('enforces 1 RMB = 100 points and 8,000,000 default pool conservation', () => {
    expect(POINTS_PER_RMB).toBe(100);
    expect(
      SEMESTER_BUDGET_DEFAULTS.regularPoolPoints + SEMESTER_BUDGET_DEFAULTS.reservePoolPoints,
    ).toBe(SEMESTER_BUDGET_DEFAULTS.totalPoolPoints);
    expect(computeCircuitBreakerPoints(SEMESTER_BUDGET_DEFAULTS.totalPoolPoints)).toBe(7_840_000);
  });

  it('stores all model prices as non-negative safe integers', () => {
    for (const spec of MODEL_CATALOG) {
      expect(Number.isSafeInteger(spec.points)).toBe(true);
      expect(Number.isSafeInteger(spec.listPriceCents)).toBe(true);
      expect(spec.points).toBeGreaterThanOrEqual(0);
    }
  });

  it('matches default workflow freeze amount (1 concept + 2 materials + 1 mini video = 287 pts)', () => {
    const seedream55 = MODEL_CATALOG.find((m) => m.id === 'seedream-5.5')!;
    const seedanceMini = MODEL_CATALOG.find((m) => m.id === 'seedance-2.0-mini')!;
    const total = sumPoints([seedream55.points, seedream55.points * 2, seedanceMini.points]);
    expect(total).toBe(287);
  });

  it('rejects floating point or negative point values', () => {
    expect(() => assertSafeIntegerPoints(12.5)).toThrow(RangeError);
    expect(() => assertSafeIntegerPoints(-1)).toThrow(RangeError);
  });

  it('keeps percentage intermediates exact and rejects overflowing point totals', () => {
    expect(computeCircuitBreakerPoints(Number.MAX_SAFE_INTEGER, 90)).toBe(8_106_479_329_266_891);
    expect(() => computeCircuitBreakerPoints(Number.MAX_SAFE_INTEGER, 101)).toThrow(RangeError);
    expect(() => sumPoints([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
  });
});
