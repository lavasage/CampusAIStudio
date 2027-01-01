import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { expect, it, vi } from 'vitest';
import { patrol } from '../src/patrol.js';
import {
  manualPatrolQueue,
  patrolQueueName,
  redisOptions,
} from '../../api/src/modules/ops/patrol-queue.js';
import { harness, steps } from './fixture.js';

it('does not mark an interrupted patrol as completed', async () => {
  const h = await harness();
  const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
  const api = manualPatrolQueue({ WORKER_QUEUE_PREFIX: h.prefix, REDIS_URL: url });
  let w: Worker | undefined;
  try {
    const r = await h.order({ steps: steps.slice(0, 2) });
    const actor = {
      tenantId: r.tenantId,
      userId: 'testops',
      role: 'PLATFORM_OPS',
      tenantName: 'mock',
      account: 'op',
      displayName: 'op',
    } as const;
    const consumer = h.makeConsumer();
    const changed = await h.db.nodeRun.updateMany({
      where: { workflowRunId: r.runId },
      data: { status: 'RETRY_WAIT' },
    });
    expect(changed.count).toBe(2);
    const exec = vi.spyOn(consumer, 'execute').mockImplementation(async () => {
      await h.db.patrolLease.updateMany({
        where: { tenantId: r.tenantId },
        data: { leaseExpiresAt: new Date(0) },
      });
      return true;
    });
    w = new Worker(patrolQueueName, (job) => patrol(h.db, job.data.tenantId, 'review', consumer), {
      prefix: h.prefix,
      connection: { ...redisOptions(url), maxRetriesPerRequest: null },
    });
    const queueWorker = w;
    const finish = new Promise<void>((resolve, reject) => {
      queueWorker.once('completed', () => resolve());
      queueWorker.once('failed', () => resolve());
      queueWorker.once('error', reject);
    });
    const { id } = await api.submit(actor, randomUUID());
    await finish;
    const result = await api.status(actor, id);
    const receipt = await h.db.reconciliationRun.findFirstOrThrow({
      where: { tenantId: r.tenantId },
    });
    console.log(
      'PATROL',
      JSON.stringify({
        eligible: changed.count,
        visited: exec.mock.calls.length,
        markedComplete: !!receipt.completedAt,
        display: result.status,
        checked: result.checked,
      }),
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect.soft(result.status).not.toBe('COMPLETED');
    expect.soft(receipt.completedAt).toBeNull();
  } finally {
    vi.restoreAllMocks();
    await w?.close();
    await api.close();
    await h.close();
  }
}, 120000);
