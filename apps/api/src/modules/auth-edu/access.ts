import { Prisma } from '@prisma/client';
import { RunViewSchema, SpaceViewSchema, type SessionUser } from '@campus-ai/shared';
import type { Action, Resource, RolePolicy } from './ability.js';
import { denied } from './session.js';
import { personalAvailable } from '../ledger/balances.js';

type Db = Prisma.TransactionClient;

export function requireAction(policy: RolePolicy, action: Action, resource: Resource) {
  if (!policy.can(action, resource)) denied();
}

function readableFields(policy: RolePolicy, resource: Resource, data: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => policy.can('read', resource, key)),
  );
}

// s is the tenant-scoped Space alias in each calling query.
export function spaceReadScope(actor: SessionUser) {
  switch (actor.role) {
    case 'SCHOOL_ADMIN':
      return Prisma.sql`TRUE`;
    case 'TEACHER':
      return Prisma.sql`(s."ownerId" = ${actor.userId} OR EXISTS (
        SELECT 1 FROM "SpaceHandover" h WHERE h."tenantId" = s."tenantId" AND h."spaceId" = s.id
          AND h."previousOwnerId" = ${actor.userId}
          AND h."transferredAt" <= timezone('UTC', statement_timestamp())
          AND h."handoverReadUntil" > timezone('UTC', statement_timestamp())))`;
    case 'STUDENT':
    case 'TA': {
      const archived =
        actor.role === 'STUDENT'
          ? Prisma.sql`OR (s.status = 'ARCHIVED' AND m.status = 'ARCHIVED')`
          : Prisma.empty;
      return Prisma.sql`EXISTS (SELECT 1 FROM "SpaceMember" m
        WHERE m."tenantId" = s."tenantId" AND m."spaceId" = s.id
          AND m."userId" = ${actor.userId} AND ((s.status = 'ACTIVE' AND m.status = 'ACTIVE') ${archived}))`;
    }
    default:
      return Prisma.sql`FALSE`;
  }
}

function runReadScope(actor: SessionUser) {
  switch (actor.role) {
    case 'STUDENT':
      return Prisma.sql`r."studentId" = ${actor.userId} AND ${spaceReadScope(actor)}`;
    case 'TEACHER':
      return Prisma.sql`(${spaceReadScope(actor)} AND (EXISTS (SELECT 1 FROM "Assignment" x WHERE x."tenantId"=r."tenantId" AND x.id=r."assignmentId" AND NOT x."manualSubmission") OR EXISTS (SELECT 1 FROM "Submission" sub WHERE sub."tenantId"=r."tenantId" AND sub."workflowRunId"=r.id)))`;
    case 'PLATFORM_OPS':
      return Prisma.sql`EXISTS (
      SELECT 1 FROM "OpsTicket" t WHERE t."tenantId" = r."tenantId" AND t."targetTaskId" = r.id
        AND t."operatorId" = ${actor.userId} AND t.status = 'OPEN')`;
    default:
      return Prisma.sql`FALSE`;
  }
}

export async function readSpace(db: Db, actor: SessionUser, policy: RolePolicy, spaceId: string) {
  requireAction(policy, 'read', 'Space');
  const manager = actor.role === 'TEACHER' || actor.role === 'SCHOOL_ADMIN';
  const [row] = await db.$queryRaw<
    {
      id: string;
      name: string;
      type: 'COURSE' | 'PROJECT';
      budget: bigint | null;
      status: 'ACTIVE' | 'ARCHIVED';
      unallocated: bigint | null;
      held: bigint | null;
      settled: bigint | null;
      pool: bigint | null;
    }[]
  >`
    SELECT s.id, s.name, s.type,s.status,
      CASE WHEN ${manager} THEN bal."unallocatedPoints" END AS unallocated,
      CASE WHEN ${manager} THEN s."frozenPoints" END AS held,
      CASE WHEN ${manager} THEN s."settledPoints" END AS settled,
      CASE WHEN ${manager} THEN s."budgetPoints" END AS budget,
      CASE WHEN s.type = 'PROJECT' AND ${manager || actor.role === 'STUDENT'}
        THEN s."budgetPoints" - s."settledPoints" - s."frozenPoints" END AS pool
    FROM "Space" s LEFT JOIN "SpaceBalance" bal ON (bal."tenantId",bal."spaceId")=(s."tenantId",s.id)
    WHERE s."tenantId" = ${actor.tenantId} AND s.id = ${spaceId} AND ${spaceReadScope(actor)}`;
  if (!row) denied();
  const data: Record<string, unknown> = { id: row.id, name: row.name, type: row.type };
  if (row.budget !== null) data.budgetPoints = row.budget.toString();
  if (row.pool !== null) data.poolAvailablePoints = row.pool.toString();
  if (manager) data.status = row.status;
  if (row.unallocated !== null) data.unallocatedPoints = String(row.unallocated);
  if (row.held !== null) data.frozenPoints = String(row.held);
  if (row.settled !== null) data.settledPoints = String(row.settled);
  if (manager && policy.can('read', 'Space', 'members')) {
    requireAction(policy, 'read', 'Roster');
    const members = await db.spaceMember.findMany({
      where: { tenantId: actor.tenantId, spaceId, user: { role: 'STUDENT' } },
      select: {
        userId: true,
        status: true,
        adminFrozenPoints: true,
        taskFrozenPoints: true,
        wallet: {
          select: { availablePoints: true, personalLimitPoints: true, settledPoints: true },
        },
        user: { select: { displayName: true, account: true } },
      },
      orderBy: { userId: 'asc' },
    });
    data.members = members.map((m) =>
      readableFields(policy, 'Roster', {
        userId: m.userId,
        status: m.status,
        displayName: m.user.displayName,
        studentNumber: m.user.account,
        availablePoints: String(personalAvailable(row, m)),
        adminFrozenPoints: String(m.adminFrozenPoints),
        taskFrozenPoints: String(m.taskFrozenPoints),
        settledPoints: String(m.wallet?.settledPoints ?? 0n),
        ...(row.type === 'PROJECT'
          ? { personalLimitPoints: String(m.wallet?.personalLimitPoints ?? 0n) }
          : {}),
      }),
    );
  }
  if (actor.role === 'STUDENT') {
    const member = await db.spaceMember.findFirst({
      where: { tenantId: actor.tenantId, spaceId, userId: actor.userId, status: row.status },
      select: {
        adminFrozenPoints: true,
        taskFrozenPoints: true,
        wallet: {
          select: { availablePoints: true, settledPoints: true, personalLimitPoints: true },
        },
      },
    });
    if (!member) denied();
    const { wallet, adminFrozenPoints, taskFrozenPoints } = member;
    const settled = wallet?.settledPoints ?? 0n;
    const limit = wallet?.personalLimitPoints ?? 0n;
    data.myAvailablePoints = personalAvailable(row, member).toString();
    data.mySettledPoints = settled.toString();
    data.myAdminFrozenPoints = adminFrozenPoints.toString();
    data.myTaskFrozenPoints = taskFrozenPoints.toString();
    if (row.type === 'PROJECT') data.myLimitPoints = limit.toString();
  }
  return SpaceViewSchema.parse(readableFields(policy, 'Space', data));
}

export async function readRun(db: Db, actor: SessionUser, policy: RolePolicy, id: string) {
  requireAction(policy, 'read', 'WorkflowRun');
  const [run] = await db.$queryRaw<
    { id: string; spaceId: string; status: string; settledPoints: number }[]
  >`
    SELECT r.id, r."spaceId", r.status, r."settledPoints" FROM "WorkflowRun" r
    JOIN "Space" s ON (s."tenantId", s.id) = (r."tenantId", r."spaceId")
    WHERE r."tenantId" = ${actor.tenantId} AND r.id = ${id} AND ${runReadScope(actor)}`;
  if (!run) denied();
  return RunViewSchema.parse(readableFields(policy, 'WorkflowRun', run));
}

export async function readableAsset(
  db: Db,
  actor: SessionUser,
  policy: RolePolicy,
  assetId: string,
) {
  if (!policy.can('read', 'Asset', 'content')) denied();
  const delivery =
    actor.role === 'STUDENT'
      ? Prisma.sql`AND (s.status <> 'ARCHIVED' OR
        (n."isActiveAttempt" AND n.status = 'SUCCEEDED' AND n."accountingFinalized"))
      AND (
    r."billingUnit" <> 'WHOLE_ORDER' OR (
      r.status = 'SUCCEEDED' AND r."accountingFinalized" AND n."isActiveAttempt"
      AND n.status = 'SUCCEEDED' AND n."accountingFinalized" AND NOT EXISTS (
        SELECT 1 FROM "NodeRun" later WHERE later."tenantId" = r."tenantId"
        AND later."workflowRunId" = r.id AND later."isActiveAttempt" AND later."stepIndex" > n."stepIndex"
      )
    )
  )`
      : actor.role === 'PLATFORM_OPS'
        ? Prisma.sql`AND EXISTS (
        SELECT 1 FROM "OpsTicket" ticket
        WHERE ticket."tenantId"=r."tenantId" AND ticket."targetTaskId"=r.id
          AND ticket."operatorId"=${actor.userId} AND ticket.status='OPEN'
          AND ticket."consentingUserId"=r."studentId" AND ticket."approvedAssetId"=a.id
          AND ticket."assetReadUntil">timezone('UTC', statement_timestamp())
      )`
        : Prisma.empty;
  const access =
    actor.role === 'STUDENT'
      ? Prisma.sql`(${runReadScope(actor)} OR (s.status='ACTIVE' AND r."accountingFinalized" AND n."isActiveAttempt" AND n.status='SUCCEEDED' AND n."accountingFinalized"
  AND EXISTS(SELECT 1 FROM "SpaceMember" m WHERE m."tenantId"=r."tenantId" AND m."spaceId"=s.id AND m."userId"=${actor.userId} AND m.status='ACTIVE' AND (
   (s.type='PROJECT' AND a."sharedScope"='PROJECT') OR (a."sharedScope"='GROUP' AND a."sharedGroupId"=m."groupId")))))`
      : runReadScope(actor);
  const [asset] = await db.$queryRaw<
    { objectKey: string; contentType: string; byteLength: bigint; sha256: string }[]
  >`
    SELECT a."objectKey", a."contentType", a."byteLength", a.sha256 FROM "AssetObject" a
    JOIN "NodeRun" n ON (n."tenantId", n.id) = (a."tenantId", a."nodeRunId")
    JOIN "WorkflowRun" r ON (r."tenantId", r.id) = (n."tenantId", n."workflowRunId")
    JOIN "Space" s ON (s."tenantId", s.id) = (r."tenantId", r."spaceId")
    WHERE a."tenantId" = ${actor.tenantId} AND a.id = ${assetId} AND ${access} ${delivery}`;
  if (!asset || !asset.objectKey.startsWith(actor.tenantId + '/')) denied();
  return asset;
}

export async function lockSpace(
  tx: Db,
  tenantId: string,
  spaceId: string,
  includeArchived = false,
) {
  const [space] = await tx.$queryRaw<
    {
      id: string;
      ownerId: string | null;
      type: 'COURSE' | 'PROJECT';
      status: 'ACTIVE' | 'ARCHIVED';
      budgetPoints: bigint;
      frozenPoints: bigint;
      settledPoints: bigint;
    }[]
  >`
    SELECT id, "ownerId", type, status, "budgetPoints", "frozenPoints", "settledPoints" FROM "Space"
    WHERE "tenantId" = ${tenantId} AND id = ${spaceId} AND (${includeArchived} OR status = 'ACTIVE') FOR UPDATE`;
  if (!space) denied();
  return space;
}

export async function lockActiveMember(
  tx: Db,
  actor: SessionUser,
  spaceId: string,
  userId: string,
  role: 'TA' | 'STUDENT',
) {
  const [member] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM "SpaceMember" m JOIN "User" u ON (u."tenantId", u.id) = (m."tenantId", m."userId")
    WHERE m."tenantId" = ${actor.tenantId} AND m."spaceId" = ${spaceId} AND m."userId" = ${userId}
      AND m.status = 'ACTIVE' AND u.role = ${role}::"Role" AND u.status = 'ACTIVE' FOR UPDATE OF m`;
  if (!member) denied();
}
