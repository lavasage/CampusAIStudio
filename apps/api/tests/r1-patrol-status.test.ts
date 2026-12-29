import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Job, Worker } from 'bullmq';
import { expect, it, vi } from 'vitest';
import {
  manualPatrolQueue,
  patrolQueueName,
  redisOptions,
} from '../src/modules/ops/patrol-queue.js';

const actor = {
  tenantId: 'test-school',
  tenantName: 'School',
  userId: 'test-operator',
  account: 'ops',
  displayName: 'Operator',
  role: 'PLATFORM_OPS',
} as const;

for (const acquired of [true, false]) {
  it(
    'reads the actual patrol receipt when the job finishes during status lookup, lease=' + acquired,
    async () => {
      const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
      const { hostname, port } = new URL(url);
      if (hostname !== '127.0.0.1' || port !== '48171') throw Error('Isolated Redis required');
      const prefix = 'cas-q-patrol-' + randomUUID();
      const api = manualPatrolQueue({ REDIS_URL: url, WORKER_QUEUE_PREFIX: prefix });
      const worker = new Worker(
        patrolQueueName,
        async () => ({ acquired, checked: acquired ? 7 : 0 }),
        {
          autorun: false,
          prefix,
          connection: { ...redisOptions(url), maxRetriesPerRequest: null },
        },
      );
      const readState = Job.prototype.getState;
      const hook = vi.spyOn(Job.prototype, 'getState');
      try {
        const { id } = await api.submit(actor, randomUUID());
        await expect(api.status({ ...actor, tenantId: 'other' }, id)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        // Freeze only the timing. The queue, processor and two reads use real Redis.
        hook.mockImplementationOnce(async function (this: Job) {
          expect(this.id).toBe(id);
          expect(this.returnvalue).toBeFalsy();
          const finished = once(worker, 'completed');
          void worker.run();
          await finished;
          return readState.call(this);
        });
        const first = await api.status(actor, id);
        expect(hook).toHaveBeenCalled();
        const expected = { id, status: acquired ? 'COMPLETED' : 'BUSY', checked: acquired ? 7 : 0 };
        expect(await api.status(actor, id)).toEqual(expected);
        expect(first).toEqual(expected);
      } finally {
        hook.mockRestore();
        await worker.close();
        await api.close();
      }
    },
  );
}

it('reports the last checked count after a failed patrol without exposing error details', async () => {
  const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:48171';
  if (new URL(url).host !== '127.0.0.1:48171') throw Error('Isolated Redis required');
  const prefix = 'cas-q-patrol-' + randomUUID();
  const api = manualPatrolQueue({ REDIS_URL: url, WORKER_QUEUE_PREFIX: prefix });
  const worker = new Worker(
    patrolQueueName,
    async (job) => {
      await job.updateProgress({ checked: 1 });
      throw Error('test lease lost');
    },
    { autorun: false, prefix, connection: { ...redisOptions(url), maxRetriesPerRequest: null } },
  );
  const original = Job.prototype.getState;
  const hook = vi.spyOn(Job.prototype, 'getState');
  try {
    const { id } = await api.submit(actor, randomUUID());
    hook.mockImplementationOnce(async function (this: Job) {
      const done = once(worker, 'failed');
      void worker.run();
      await done;
      return original.call(this);
    });
    const initial = await api.status(actor, id);
    const final = await api.status(actor, id);
    console.log('PATROL INTERRUPTED', JSON.stringify({ initial, final }));
    expect(initial).toEqual({ id, status: 'FAILED', checked: 1 });
    expect(final).toEqual(initial);
    await expect(api.status({ ...actor, tenantId: 'other' }, id)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  } finally {
    hook.mockRestore();
    await worker.close();
    await api.close();
  }
});
