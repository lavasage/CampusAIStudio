import type { GenerationTask, TransactionalOutbox } from '@prisma/client';
import { completeExit } from '../auth-edu/enrollment.js';
import { lockConcurrency, lockFundingSpace, lockMember, type Tx } from '../ledger/locks.js';
import { postTerminal, releaseSlot } from '../ledger/task-funds.js';

export async function reconcileLegacyDeadLetter(tx: Tx, event: TransactionalOutbox) {
  if (
    event.aggregateType !== 'GenerationTask' ||
    event.eventType !== 'QUEUED' ||
    event.status !== 'DEAD_LETTER'
  )
    return false;
  const { tenantId, aggregateId: id } = event;
  const scope = await tx.generationTask.findUnique({
    where: { tenantId_id: { tenantId, id } },
    select: { spaceId: true, studentId: true },
  });
  if (!scope) return false;
  const { spaceId, studentId: userId } = scope;
  const key = { tenantId, spaceId, userId };
  const space = await lockFundingSpace(tx, tenantId, spaceId, true);
  const membership = await tx.spaceMember.findUnique({
    where: { tenantId_spaceId_userId: key },
    select: { id: true },
  });
  const member = membership ? await lockMember(tx, key) : null;
  const user =
    member ||
    (await tx.user.findUnique({
      where: { tenantId_id: { tenantId, id: userId } },
      select: { id: true },
    }));
  const slots = user ? await lockConcurrency(tx, tenantId, userId) : null;
  const [task] = await tx.$queryRaw<
    GenerationTask[]
  >`SELECT * FROM "GenerationTask" WHERE "tenantId"=${tenantId} AND id=${id} FOR UPDATE`;
  if (!task || ['FAILED', 'CANCELLED', 'SUCCEEDED', 'PARTIAL_SUCCEEDED'].includes(task.status))
    return true;
  const traceId = event.traceId ?? event.id;
  const reason = 'DEAD_LETTER_VERIFY_UPSTREAM ' + event.id;
  const previous = await tx.reconciliationAlert.findFirst({
    where: { tenantId, reason, resolvedAt: null },
  });
  if (!previous)
    await tx.reconciliationAlert.create({
      data: { tenantId, generationTaskId: id, traceId, reason },
    });
  else if (previous.generationTaskId !== id)
    await tx.reconciliationAlert.update({
      where: { id: previous.id },
      data: { generationTaskId: id },
    });
  if (
    event.enqueueUncertain ||
    task.upstreamTaskId !== null ||
    task.status !== 'QUEUED' ||
    task.settledPoints ||
    task.releasedPoints ||
    task.frozenPoints <= 0 ||
    slots === 0 ||
    (event.payloadJson as { taskId?: string } | null)?.taskId !== id
  )
    return true;
  const possibleDispatch = await tx.transactionalOutbox.findFirst({
    where: {
      tenantId,
      aggregateType: 'GenerationTask',
      aggregateId: id,
      OR: [
        { status: { not: 'DEAD_LETTER' } },
        { enqueueUncertain: true },
        { publishedAt: { not: null } },
      ],
    },
    select: { id: true },
  });
  if (possibleDispatch || space.frozenPoints < BigInt(task.frozenPoints)) return true;

  // Before member wallets, a course held the points directly. Only return them to a wallet
  // when its recorded freezes include the legacy tasks in addition to its modern workflows.
  const holds = { tenantId, spaceId, studentId: userId };
  const modern = member
    ? await tx.workflowRun.aggregate({ where: holds, _sum: { frozenPoints: true } })
    : null;
  const attributed = (member?.taskFrozenPoints ?? 0n) - BigInt(modern?._sum.frozenPoints ?? 0);
  if (attributed !== 0n) {
    const legacy = await tx.generationTask.aggregate({
      where: holds,
      _sum: { frozenPoints: true },
    });
    if (!member?.wallet || attributed !== BigInt(legacy._sum.frozenPoints ?? 0)) return true;
    await postTerminal(tx, space, key, id, null, task.frozenPoints, 0, 'RELEASED', traceId);
  } else {
    await tx.space.update({
      where: { tenantId, id: spaceId },
      data: { frozenPoints: { decrement: task.frozenPoints } },
    });
    if (space.type === 'COURSE')
      await tx.spaceBalance.update({
        where: { tenantId_spaceId: { tenantId, spaceId } },
        data: { unallocatedPoints: { increment: task.frozenPoints } },
      });
    await tx.walletLedgerEntry.create({
      data: {
        tenantId,
        spaceId,
        semesterId: space.semesterId,
        actorId: 'SYSTEM',
        targetStudent: userId,
        taskId: id,
        eventType: 'RELEASED',
        deltaPoints: task.frozenPoints,
        reason: 'Legacy task never enqueued',
        traceId,
      },
    });
  }
  await tx.generationTask.update({
    where: { tenantId_id: { tenantId, id } },
    data: { status: 'FAILED', frozenPoints: 0, releasedPoints: { increment: task.frozenPoints } },
  });
  if (slots !== null) await releaseSlot(tx, key);
  if (member?.status === 'PENDING_EXIT')
    await completeExit(tx, space, tenantId, userId, 'SYSTEM', traceId);
  await tx.reconciliationAlert.updateMany({
    where: {
      tenantId,
      generationTaskId: id,
      resolvedAt: null,
      reason: { startsWith: 'DEAD_LETTER_VERIFY_UPSTREAM ' },
    },
    data: { resolvedAt: new Date() },
  });
  return true;
}
