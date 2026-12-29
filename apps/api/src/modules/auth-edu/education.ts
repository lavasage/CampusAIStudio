import { teamSnapshot } from './teams.js';
import type { Prisma } from '@prisma/client';
import type { SessionUser, GradeSubmissionSchema } from '@campus-ai/shared';
import type { z } from 'zod';
import { lockActiveMember, lockSpace } from './access.js';
import { ApiError, denied } from './session.js';
import { appendAudit } from '../observability-audit/audit.js';
import { fundSpace, recordHandover } from '../ledger/space-funding.js';
import { lockFundingSpace } from '../ledger/locks.js';

export async function closeTicket(
  tx: Prisma.TransactionClient,
  actor: SessionUser,
  id: string,
  traceId: string,
) {
  if (actor.role !== 'PLATFORM_OPS') denied();
  const where = { tenantId: actor.tenantId, id, operatorId: actor.userId };
  const result = await tx.opsTicket.updateMany({
    where: { ...where, status: 'OPEN' },
    data: { status: 'CLOSED', closedAt: new Date() },
  });
  if (result.count)
    await appendAudit(tx, 'OPS_TICKET_CLOSED', traceId, actor.tenantId, actor.userId, id);
  else if (
    !(await tx.opsTicket.findFirst({ where: { ...where, status: 'CLOSED' }, select: { id: true } }))
  )
    denied();
  return { id };
}

export async function approveSupplement(
  tx: Prisma.TransactionClient,
  actor: SessionUser,
  spaceId: string,
  id: string,
  traceId: string,
  allocation?: { points: number; evidence: string },
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  const { tenantId } = actor;
  const space = await lockFundingSpace(tx, tenantId, spaceId);
  const request = await tx.budgetSupplementRequest.findFirst({ where: { tenantId, spaceId, id } });
  if (!request) denied();
  if (allocation && allocation.points !== request.requestedPoints)
    throw new ApiError(409, 'REQUEST_AMOUNT_MISMATCH');
  const operationKey = JSON.stringify(['RESERVE_SUPPLEMENT', id]);
  if (request.status === 'APPROVED') {
    if (!allocation) return { id };
    const posted = await tx.walletLedgerEntry.findUnique({
      where: { tenantId_operationKey: { tenantId, operationKey } },
    });
    if (!posted || posted.reason !== allocation.evidence)
      throw new ApiError(409, 'REQUEST_ALREADY_APPROVED');
    return { id: posted.id.toString() };
  }
  if (request.status !== 'PENDING') throw new ApiError(409, 'REQUEST_CLOSED');
  const posted = await fundSpace(
    tx,
    actor,
    space,
    'RESERVE',
    request.requestedPoints,
    allocation?.evidence ?? request.evidence,
    traceId,
    operationKey,
  );
  await tx.budgetSupplementRequest.update({
    where: { id, tenantId, spaceId },
    data: { status: 'APPROVED', approvedBy: actor.userId, decidedAt: new Date() },
  });
  await appendAudit(tx, 'SUPPLEMENT_APPROVED', traceId, tenantId, actor.userId, id);
  return allocation ? posted : { id };
}

export async function registerSupplement(
  tx: Prisma.TransactionClient,
  actor: SessionUser,
  spaceId: string,
  requestedPoints: number,
  evidence: string,
  traceId: string,
) {
  const { tenantId, userId } = actor;
  const space = await lockSpace(tx, tenantId, spaceId);
  if (!space.ownerId) denied();
  if (actor.role === 'TA') await lockActiveMember(tx, actor, spaceId, userId, 'TA');
  else if (actor.role !== 'TEACHER' || space.ownerId !== userId) denied();
  const result = await tx.budgetSupplementRequest.create({
    data: {
      tenantId,
      spaceId,
      registeredBy: userId,
      responsibleTeacherId: space.ownerId,
      requestedPoints,
      evidence,
    },
    select: { id: true },
  });
  await appendAudit(tx, 'SUPPLEMENT_REGISTERED', traceId, tenantId, userId, result.id);
  return result;
}

export async function recordSubmission(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    spaceId: string;
    assignmentId: string;
    studentId: string;
    workflowRunId: string;
  },
) {
  // The caller holds the parent run. A successful retry updates the same student's existing delivery.
  if (
    !(await tx.submission.count({
      where: { tenantId: input.tenantId, workflowRunId: input.workflowRunId },
    }))
  ) {
    const { tenantId, spaceId, assignmentId, studentId, workflowRunId } = input;
    const task = await tx.assignment.findUniqueOrThrow({
      where: { id: assignmentId, tenantId, spaceId },
      select: { groupWork: true },
    });
    let snapshot: Prisma.InputJsonValue | undefined;
    if (task.groupWork) {
      snapshot = await teamSnapshot(tx, { tenantId, spaceId }, studentId, false);
      if (!snapshot) {
        const run = await tx.workflowRun.findFirstOrThrow({
          where: { tenantId, id: workflowRunId },
          select: { intentSnapshot: true },
        });
        snapshot = (run.intentSnapshot as { team?: Prisma.InputJsonValue }).team;
      }
    }
    await tx.submission.create({ data: { ...input, teamSnapshot: snapshot } });
  }
}

export async function gradeSubmission(
  tx: Prisma.TransactionClient,
  actor: SessionUser,
  spaceId: string,
  submissionId: string,
  review: z.infer<typeof GradeSubmissionSchema>,
  traceId: string,
) {
  const { tenantId, userId } = actor;
  const space = await lockSpace(tx, tenantId, spaceId);
  if (actor.role !== 'TEACHER' || space.ownerId !== userId) denied();
  const target = await tx.submission.findFirst({
    where: { tenantId, spaceId, id: submissionId },
    select: { id: true },
  });
  if (!target) denied();
  const key = { tenantId, spaceId, submissionId };
  // All grading and ownership changes serialize on lockSpace. Re-read inside
  // that lock so two first scores cannot both be accepted as new.
  const { expectedVersion, ...fields } = review;
  const current = await tx.submissionReview.findUnique({
    where: { tenantId_spaceId_submissionId: key },
    select: {
      id: true,
      version: true,
      reviewerId: true,
      score: true,
      comment: true,
      recommended: true,
    },
  });
  if ((expectedVersion ?? 0) !== (current?.version ?? 0)) {
    // The response may have been lost after commit. Never acknowledge an
    // earlier edit just because the content later changed back to it.
    if (
      current &&
      expectedVersion !== undefined &&
      current.version === expectedVersion + 1 &&
      current.reviewerId === userId &&
      current.score === fields.score &&
      current.comment === fields.comment &&
      current.recommended === fields.recommended
    )
      return { id: current.id };
    throw new ApiError(409, 'REVIEW_CHANGED');
  }
  const data = { ...fields, reviewerId: userId };
  const result = current
    ? await tx.submissionReview.update({
        where: { id: current.id, ...key, version: current.version },
        data: { ...data, version: { increment: 1 } },
        select: { id: true },
      })
    : await tx.submissionReview.create({ data: { ...key, ...data }, select: { id: true } });
  await appendAudit(tx, 'SUBMISSION_GRADED', traceId, tenantId, userId, submissionId);
  return result;
}

export async function handover(
  tx: Prisma.TransactionClient,
  actor: SessionUser,
  spaceId: string,
  newOwnerId: string,
  traceId: string,
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  const tenantId = actor.tenantId;
  const space = await lockSpace(tx, tenantId, spaceId);
  if (!space.ownerId || space.ownerId === newOwnerId) throw new ApiError(409, 'OWNER_UNCHANGED');
  const newOwner = await tx.user.findFirst({
    where: { tenantId, id: newOwnerId, role: 'TEACHER', status: 'ACTIVE' },
    select: { id: true },
  });
  if (!newOwner) denied();
  const [clock] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT timezone('UTC', statement_timestamp()) AS now`;
  const transferredAt = clock!.now;
  const result = await tx.spaceHandover.create({
    data: {
      tenantId,
      spaceId,
      previousOwnerId: space.ownerId,
      newOwnerId,
      transferredAt,
      handoverReadUntil: new Date(transferredAt.getTime() + 600_000),
    },
    select: { id: true },
  });
  await tx.space.update({
    where: { tenantId_id: { tenantId, id: spaceId } },
    data: { ownerId: newOwnerId },
  });
  await tx.budgetSupplementRequest.updateMany({
    where: { tenantId, spaceId, status: 'PENDING' },
    data: { responsibleTeacherId: newOwnerId },
  });
  await recordHandover(tx, actor, spaceId, space.ownerId, newOwnerId, traceId);
  await appendAudit(tx, 'SPACE_HANDOVER', traceId, tenantId, actor.userId, spaceId);
  return result;
}
