import { describe, expect, it } from 'vitest';
import { DEFAULT_JOB_OPTIONS, QUEUE_NAMES, TIMEOUT_PATROL_THRESHOLD_MS } from './queues.js';

describe('worker queue & patrol defaults', () => {
  it('defines distinct queues for generation, outbox relay, and 30-min timeout patrol', () => {
    const names = new Set(Object.values(QUEUE_NAMES));
    expect(names.size).toBe(3);
    expect(TIMEOUT_PATROL_THRESHOLD_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_JOB_OPTIONS.attempts).toBeGreaterThanOrEqual(3);
  });
});
