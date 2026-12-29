import type { Prisma } from '@prisma/client';
import { SEMESTER_BUDGET_DEFAULTS } from '@campus-ai/shared';
import { lockSpace } from '../auth-edu/access.js';
import { ApiError, denied } from '../auth-edu/session.js';

export type Tx = Prisma.TransactionClient;
export type MemberKey = { tenantId: string; spaceId: string; userId: string };
export type LockedSpace = Awaited<ReturnType<typeof lockFundingSpace>>;
export type LockedMember = Awaited<ReturnType<typeof lockMember>>;

export function conflict(code: string): never {
  throw new ApiError(409, code);
}

export async function lockSemester(tx: Tx, tenantId: string, semesterId: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "SemesterBudget"
    WHERE "tenantId" = ${tenantId} AND id = ${semesterId} FOR UPDATE`;
  if (!row) denied();
}

// A semester lock serializes cross-space exposure reads. Subsequent statements use READ COMMITTED.
export async function lockFundingSpace(
  tx: Tx,
  tenantId: string,
  spaceId: string,
  includeArchived = false,
) {
  const [semester] = await tx.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM "SemesterBudget" b JOIN "Space" s ON (s."tenantId", s."semesterId") = (b."tenantId", b.id)
    WHERE b."tenantId" = ${tenantId} AND s.id = ${spaceId} FOR UPDATE OF b`;
  if (!semester) denied();
  const space = await lockSpace(tx, tenantId, spaceId, includeArchived);
  return { ...space, semesterId: semester.id };
}

export async function lockMember(tx: Tx, key: MemberKey) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT m.id FROM "SpaceMember" m
    JOIN "User" u ON (u."tenantId", u.id) = (m."tenantId", m."userId")
    WHERE m."tenantId" = ${key.tenantId} AND m."spaceId" = ${key.spaceId} AND m."userId" = ${key.userId}
    AND u.role = 'STUDENT' FOR UPDATE OF m`;
  if (!row) denied();
  return tx.spaceMember.findUniqueOrThrow({
    where: { id: row.id },
    include: { wallet: true, user: { select: { status: true } } },
  });
}
export function requireActiveMember(member: LockedMember) {
  if (member.status !== 'ACTIVE' || member.user.status !== 'ACTIVE') denied();
}

export async function lockConcurrency(tx: Tx, tenantId: string, userId: string) {
  await tx.$executeRaw`INSERT INTO "UserConcurrencyLock" ("tenantId","userId","inFlight")
    SELECT ${tenantId}, ${userId}, (
      (SELECT count(*) FROM "WorkflowRun" WHERE "tenantId"=${tenantId} AND "studentId"=${userId}
        AND status NOT IN ('SUCCEEDED','PARTIAL_SUCCEEDED','FAILED','CANCELLED')) +
      (SELECT count(*) FROM "GenerationTask" WHERE "tenantId"=${tenantId} AND "studentId"=${userId}
        AND status NOT IN ('SUCCEEDED','PARTIAL_SUCCEEDED','FAILED','CANCELLED'))
    )::int ON CONFLICT ("tenantId","userId") DO NOTHING`;
  const [row] = await tx.$queryRaw<
    { inFlight: number }[]
  >`SELECT "inFlight" FROM "UserConcurrencyLock"
    WHERE "tenantId"=${tenantId} AND "userId"=${userId} FOR UPDATE`;
  return row!.inFlight;
}

export async function lockRunAndNodes(tx: Tx, tenantId: string, runId: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "WorkflowRun"
    WHERE "tenantId"=${tenantId} AND id=${runId} FOR UPDATE`;
  if (!row) denied();
  await tx.$queryRaw`SELECT id FROM "NodeRun" WHERE "tenantId"=${tenantId} AND "workflowRunId"=${runId}
    ORDER BY "stepIndex", id FOR UPDATE`;
  return tx.workflowRun.findUniqueOrThrow({
    where: { tenantId_id: { tenantId, id: runId } },
    include: { nodes: { where: { isActiveAttempt: true }, orderBy: { stepIndex: 'asc' } } },
  });
}

export async function semesterView(tx: Tx, tenantId: string, id: string) {
  const [row] = await tx.$queryRaw<
    {
      id: string;
      termCode: string;
      totalPoolPoints: bigint;
      regularAvailPoints: bigint;
      reserveAvailPoints: bigint;
      allocatedPoints: bigint;
      exposurePoints: bigint;
      isPausedByAdmin: boolean;
    }[]
  >`
    SELECT b.id,b."termCode",b."totalPoolPoints",b."regularAvailPoints",b."reserveAvailPoints",b."isPausedByAdmin",
      COALESCE(sum(s."budgetPoints"),0)::bigint AS "allocatedPoints",
      COALESCE(sum(s."settledPoints"+s."frozenPoints"),0)::bigint AS "exposurePoints"
    FROM "SemesterBudget" b LEFT JOIN "Space" s ON (s."tenantId",s."semesterId")=(b."tenantId",b.id)
    WHERE b."tenantId"=${tenantId} AND b.id=${id} GROUP BY b.id`;
  if (!row) denied();
  return row;
}
export function checkWatermark(budget: Awaited<ReturnType<typeof semesterView>>, points: bigint) {
  if (
    (budget.exposurePoints + points) * 100n >=
    budget.totalPoolPoints * BigInt(SEMESTER_BUDGET_DEFAULTS.circuitBreakerPercent)
  )
    conflict('SEMESTER_CIRCUIT_OPEN');
}
