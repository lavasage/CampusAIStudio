import { randomUUID } from 'node:crypto';
import {
  MODEL_CATALOG,
  sumPoints,
  type SessionUser,
  type SubmitRun,
  type RunAccepted,
} from '@campus-ai/shared';
import type { GenerationTask, Prisma } from '@prisma/client';
import { denied } from '../auth-edu/session.js';
import {
  conflict,
  lockConcurrency,
  lockFundingSpace,
  lockMember,
  lockRunAndNodes,
  requireActiveMember,
  type Tx,
} from '../ledger/locks.js';
import { personalAvailable } from '../ledger/balances.js';
import { admissionKey, freezeTask, reserveCapacity } from '../ledger/task-funds.js';

const catalog = new Map(MODEL_CATALOG.map((model) => [model.id, model]));
export function assignmentModels(ids: string[], classroom: boolean) {
  if (ids.some((id) => !catalog.has(id))) conflict('UNKNOWN_MODEL');
  const allowed = [...new Set(ids)].filter((id) => !classroom || catalog.get(id)!.classroomAllowed);
  if (!allowed.length) conflict('EMPTY_MODEL_WHITELIST');
  return allowed;
}

function historicalReceipt(
  task: Pick<GenerationTask, 'id' | 'frozenPoints' | 'settledPoints' | 'releasedPoints'>,
  available: bigint,
): RunAccepted {
  return {
    runId: task.id,
    frozenPoints: task.frozenPoints + task.settledPoints + task.releasedPoints,
    availablePoints: (available > 0n ? available : 0n).toString(),
  };
}

async function priorAdmission(
  tx: Tx,
  scope: Pick<GenerationTask, 'tenantId' | 'spaceId' | 'studentId' | 'idempotencyKey'>,
): Promise<RunAccepted | undefined> {
  const { tenantId, spaceId, studentId: userId, idempotencyKey: key } = scope;
  const membership = {
    userId,
    status: { in: ['ACTIVE', 'PENDING_EXIT'] },
    user: { status: 'ACTIVE' },
  } satisfies Prisma.SpaceMemberWhereInput;
  const legacy = await tx.generationTask.findUnique({
    where: { tenantId_spaceId_studentId_idempotencyKey: scope },
    select: { id: true, frozenPoints: true, settledPoints: true, releasedPoints: true },
  });
  if (legacy) {
    // Bootstrap tasks predate balance snapshots. Read the authorized member's current balance.
    const member = await tx.spaceMember.findFirst({
      where: { tenantId, spaceId, space: { status: 'ACTIVE' }, ...membership },
      include: { space: { select: { type: true } }, wallet: true },
    });
    if (!member) denied();
    return historicalReceipt(legacy, personalAvailable(member.space, member));
  }
  const receipt = await tx.walletLedgerEntry.findFirst({
    where: {
      tenantId,
      spaceId,
      targetStudent: userId,
      operationKey: admissionKey(spaceId, userId, key),
      eventType: 'FROZEN',
      space: { status: 'ACTIVE', members: { some: membership } },
    },
    select: { taskId: true, deltaPoints: true, availableAfterPoints: true },
  });
  if (receipt?.taskId && receipt.availableAfterPoints !== null)
    return {
      runId: receipt.taskId,
      frozenPoints: receipt.deltaPoints,
      availablePoints: receipt.availableAfterPoints.toString(),
    };
}

type PricedStep = SubmitRun['steps'][number] & {
  unitPoints: number;
  points: number;
  stepIndex: number;
};
function authorizeSteps(
  steps: SubmitRun['steps'],
  assignment: { allowedModelIds: string[]; isClassroomMode: boolean; isOpen: boolean },
) {
  if (!assignment.isOpen) conflict('ASSIGNMENT_CLOSED');
  for (const step of steps) {
    const model = catalog.get(step.modelId);
    if (
      !model ||
      !assignment.allowedModelIds.includes(step.modelId) ||
      (assignment.isClassroomMode && !model.classroomAllowed)
    )
      conflict('MODEL_NOT_ALLOWED');
  }
}

type Request =
  { kind: 'submit'; input: SubmitRun } | { kind: 'rerun'; spaceId: string; runId: string };
export async function admitRun(
  tx: Tx,
  actor: SessionUser,
  request: Request,
  key: string,
  traceId: string,
): Promise<RunAccepted> {
  if (actor.role !== 'STUDENT') denied();
  const { tenantId, userId } = actor;
  const spaceId = request.kind === 'submit' ? request.input.spaceId : request.spaceId;
  const unique = { tenantId, spaceId, studentId: userId, idempotencyKey: key };
  const replay = await priorAdmission(tx, unique);
  if (replay) return replay;
  const space = await lockFundingSpace(tx, tenantId, spaceId);
  const memberKey = { tenantId, spaceId, userId };
  const member = await lockMember(tx, memberKey);
  if (member.status === 'EXITED' || member.status === 'ARCHIVED' || member.user.status !== 'ACTIVE')
    denied();
  // The first read might have raced the committing winner while this request waited for its lock.
  const winner = await priorAdmission(tx, unique);
  if (winner) return winner;
  const existing = () =>
    tx.workflowRun.findUnique({ where: { tenantId_spaceId_studentId_idempotencyKey: unique } });
  const old = await existing();
  if (old) return historicalReceipt(old, personalAvailable(space, member));
  requireActiveMember(member);
  const inFlight = await lockConcurrency(tx, tenantId, userId);
  let runId: string;
  let assignmentId: string;
  let steps: PricedStep[];
  let prompt: string;
  let prior: Awaited<ReturnType<typeof lockRunAndNodes>> | undefined;
  if (request.kind === 'rerun') {
    // Scope the lookup before locking another run: its member and semester must already be held.
    const own = await tx.workflowRun.findFirst({
      where: { tenantId, spaceId, studentId: userId, id: request.runId },
      select: { id: true },
    });
    if (!own) denied();
    prior = await lockRunAndNodes(tx, tenantId, own.id);
    if (
      prior.status !== 'PARTIAL_SUCCEEDED' ||
      prior.billingUnit !== 'PER_STEP' ||
      !prior.accountingFinalized
    )
      conflict('RUN_NOT_RETRYABLE');
    const snapshot = prior.intentSnapshot as { steps?: PricedStep[]; prompt?: string };
    if (!Array.isArray(snapshot.steps)) conflict('MISSING_PRICE_SNAPSHOT');
    const missing = new Set(
      prior.nodes
        .filter((n) => n.status === 'FAILED' || n.status === 'CANCELLED')
        .map((n) => n.stepIndex),
    );
    steps = snapshot.steps.filter((s) => missing.has(s.stepIndex));
    runId = prior.id;
    assignmentId = prior.assignmentId;
    prompt = snapshot.prompt ?? '';
  } else {
    const input = request.input;
    steps = input.steps.map((step, stepIndex) => {
      const model = catalog.get(step.modelId);
      if (!model) conflict('MODEL_NOT_ALLOWED');
      return { ...step, stepIndex, unitPoints: model.points, points: model.points * step.quantity };
    });
    runId = randomUUID();
    assignmentId = input.assignmentId;
    prompt = input.prompt;
  }
  const assignment = await tx.assignment.findFirst({
    where: { tenantId, spaceId, id: assignmentId },
  });
  if (!assignment) denied();
  authorizeSteps(steps, assignment);
  // Silence is a model selection, with neither an upstream job nor a deliverable.
  steps = steps.filter((step) => step.modelId !== 'none');
  const points = sumPoints(steps.map((s) => s.points));
  if (!points) conflict('EMPTY_CHARGE');
  const available = await reserveCapacity(tx, space, member, memberKey, inFlight, points);
  const billingUnit = prior?.billingUnit ?? assignment.billingUnit;
  const priority = assignment.isClassroomMode ? 0 : space.type === 'COURSE' ? 1 : 2;
  if (!prior) {
    const snapshot = { prompt, steps, priority };
    const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO "WorkflowRun"
      (id,"tenantId","spaceId","studentId","assignmentId","idempotencyKey","traceId","intentSnapshot","billingUnit","frozenPoints","updatedAt")
      VALUES (${runId},${tenantId},${spaceId},${userId},${assignmentId},${key},${traceId},${JSON.stringify(snapshot)}::jsonb,${billingUnit}::"BillingUnit",${points},now())
      ON CONFLICT ("tenantId","spaceId","studentId","idempotencyKey") DO NOTHING RETURNING id`;
    if (!inserted.length)
      return (
        (await priorAdmission(tx, unique)) ??
        historicalReceipt((await existing())!, personalAvailable(space, member))
      );
  } else {
    await tx.nodeRun.updateMany({
      where: {
        tenantId,
        workflowRunId: runId,
        isActiveAttempt: true,
        stepIndex: { in: steps.map((s) => s.stepIndex) },
      },
      data: { isActiveAttempt: false },
    });
    await tx.workflowRun.update({
      where: { id: runId },
      data: {
        status: 'QUEUED',
        accountingFinalized: false,
        cancelRequested: false,
        frozenPoints: points,
        settlementSubstatus: 'NORMAL',
        enqueuedAt: new Date(),
      },
    });
  }
  const nodes = steps.map((s) => ({
    id: randomUUID(),
    tenantId,
    workflowRunId: runId,
    stepIndex: s.stepIndex,
    modelId: s.modelId,
    frozenPoints: billingUnit === 'PER_STEP' ? s.points : 0,
  }));
  await tx.nodeRun.createMany({ data: nodes });
  await freezeTask(tx, space, memberKey, runId, points, available, key, traceId);
  const payload: Prisma.InputJsonObject = {
    runId,
    spaceId,
    studentId: userId,
    assignmentId,
    nodeIds: nodes.map((n) => n.id),
    priority,
    traceId,
  };
  await tx.transactionalOutbox.create({
    data: {
      tenantId,
      aggregateType: 'WorkflowRun',
      aggregateId: runId,
      eventType: 'WORKFLOW_QUEUED',
      payloadJson: payload,
      traceId,
    },
  });
  return { runId, frozenPoints: points, availablePoints: available.toString() };
}
