import { afterEach, beforeEach, expect, it } from 'vitest';
import { lockConcurrency } from '../../api/src/modules/ledger/locks.js';
import { patrol } from '../src/patrol.js';
import { claimOutbox, relayOnce } from '../src/relay.js';
import { harness, type Harness } from './fixture.js';

let h: Harness;
const tenantId = 'legacy';
const key = { tenantId, spaceId: 'class', userId: 'prior-student' };
const taskId = 'original';
const eventId = 'old-event';
beforeEach(async () => {
  h = await harness('wp2');
}, 120_000);
afterEach(async () => {
  await h?.close();
});

it.each(['never enqueued', 'uncertain lease', 'previously dead'] as const)(
  'reconciles a migrated GenerationTask with its original freeze and outbox ID (%s)',
  async (mode) => {
    const { db } = h;
    await db.user.create({
      data: {
        id: key.userId,
        tenantId,
        account: 'prior',
        displayName: 'Prior',
        role: 'STUDENT',
        passwordHash: 'disabled',
      },
    });
    await db.spaceMember.create({ data: { ...key, taskFrozenPoints: 13 } });
    await db.memberWallet.create({ data: key });
    expect(await db.$transaction((tx) => lockConcurrency(tx, tenantId, key.userId))).toBe(1);
    const task = () => db.generationTask.findUniqueOrThrow({ where: { id: taskId } });
    const event = () => db.transactionalOutbox.findUniqueOrThrow({ where: { id: eventId } });
    const journal = () =>
      db.walletLedgerEntry.findMany({ where: { tenantId, taskId }, orderBy: { id: 'asc' } });
    const [freeze] = await journal();
    expect(freeze).toMatchObject({ taskId, eventType: 'FREEZE', deltaPoints: 13 });
    expect(await task()).toMatchObject({
      id: taskId,
      frozenPoints: 13,
      status: 'QUEUED',
      upstreamTaskId: null,
    });
    expect(await event()).toMatchObject({
      status: 'PENDING',
      aggregateId: taskId,
      aggregateType: 'GenerationTask',
      attempts: 0,
    });
    const uncertain = mode === 'uncertain lease';
    if (mode === 'previously dead') {
      await db.transactionalOutbox.update({
        where: { id: eventId },
        data: { status: 'DEAD_LETTER', attempts: 5 },
      });
      await db.reconciliationAlert.create({
        data: { tenantId, traceId: eventId, reason: 'DEAD_LETTER_VERIFY_UPSTREAM ' + eventId },
      });
    } else {
      if (uncertain) {
        await db.transactionalOutbox.update({
          where: { id: eventId },
          data: { availableAt: new Date(0) },
        });
        const [claim] = await db.$transaction((tx) => claimOutbox(tx, 'interrupted-relay'));
        expect(claim?.id).toBe(eventId);
        await db.transactionalOutbox.update({
          where: { id: eventId },
          data: { leaseExpiresAt: new Date(0) },
        });
      }
      for (let attempt = 1; attempt <= 5; attempt++) {
        await db.transactionalOutbox.update({
          where: { id: eventId },
          data: { availableAt: new Date(0) },
        });
        expect(await relayOnce(db, 'legacy-relay', h.send)).toBe(1);
        expect(await event()).toMatchObject({
          attempts: attempt,
          enqueueUncertain: uncertain,
          status: attempt === 5 ? 'DEAD_LETTER' : 'PENDING',
        });
      }
    }
    await db.generationTask.update({
      where: { id: taskId },
      data: { enqueuedAt: new Date(Date.now() - 31 * 60_000) },
    });
    const scan = () => patrol(db, tenantId, 'legacy-patrol', h.makeConsumer());
    await scan();
    await scan();
    const remaining = uncertain ? 13 : 0;
    expect(await task()).toMatchObject({
      id: taskId,
      status: uncertain ? 'QUEUED' : 'FAILED',
      upstreamTaskId: null,
      frozenPoints: remaining,
      settledPoints: 0,
      releasedPoints: 13 - remaining,
    });
    expect(await db.space.findUniqueOrThrow({ where: { id: key.spaceId } })).toMatchObject({
      frozenPoints: BigInt(remaining),
      settledPoints: 0n,
    });
    expect(
      await db.spaceMember.findUniqueOrThrow({
        where: { tenantId_spaceId_userId: key },
        include: { wallet: true },
      }),
    ).toMatchObject({
      taskFrozenPoints: BigInt(remaining),
      wallet: { availablePoints: BigInt(13 - remaining) },
    });
    expect(await db.userConcurrencyLock.findFirstOrThrow({ where: { tenantId } })).toMatchObject({
      inFlight: uncertain ? 1 : 0,
    });
    expect(await journal()).toEqual(
      uncertain
        ? [freeze]
        : [freeze, expect.objectContaining({ taskId, eventType: 'RELEASED', deltaPoints: 13 })],
    );
    const alerts = await db.reconciliationAlert.findMany({ where: { tenantId } });
    expect(alerts).toEqual([
      expect.objectContaining({
        generationTaskId: taskId,
        resolvedAt: uncertain ? null : expect.any(Date),
      }),
    ]);
    expect(await h.keys('mock-order:*')).toEqual([]);
    expect(await h.queue.getJob(eventId)).toBeFalsy();
  },
  20_000,
);

it('returns a pre-wallet course hold to the unallocated pool when the student identity is still unmigrated', async () => {
  const { db } = h;
  const pool = () =>
    db.spaceBalance.findUniqueOrThrow({
      where: { tenantId_spaceId: { tenantId, spaceId: key.spaceId } },
    });
  expect((await pool()).unallocatedPoints).toBe(27n);
  expect(await db.spaceMember.count({ where: key })).toBe(0);
  await db.generationTask.update({ where: { id: taskId }, data: { enqueuedAt: new Date(0) } });
  await db.transactionalOutbox.update({
    where: { id: eventId },
    data: { status: 'DEAD_LETTER', attempts: 5 },
  });
  const scan = () => patrol(db, tenantId, 'bootstrap', h.makeConsumer());
  expect((await scan()).checked).toBe(1);
  expect((await scan()).checked).toBe(0);
  expect((await pool()).unallocatedPoints).toBe(40n);
  expect(await db.generationTask.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({
    status: 'FAILED',
    releasedPoints: 13,
    frozenPoints: 0,
  });
  expect(
    await db.walletLedgerEntry.count({
      where: { tenantId, taskId, eventType: 'RELEASED', deltaPoints: 13 },
    }),
  ).toBe(1);
});
