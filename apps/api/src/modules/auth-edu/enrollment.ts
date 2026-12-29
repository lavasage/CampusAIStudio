import type { SessionUser, SpaceType, RosterImport } from '@campus-ai/shared';
import { RosterRowsSchema } from '@campus-ai/shared';
import { lockSpace } from './access.js';
import { ApiError, denied } from './session.js';
import {
  conflict,
  lockFundingSpace,
  lockMember,
  lockSemester,
  type LockedSpace,
  type Tx,
} from '../ledger/locks.js';
import { returnMemberFunds, returnSpaceFunds } from '../ledger/close-funds.js';
import { openMemberWallets } from '../ledger/member-funds.js';
import { openSpaceBalance } from '../ledger/space-funding.js';
import { appendAudit } from '../observability-audit/audit.js';

export async function createSpace(
  tx: Tx,
  actor: SessionUser,
  input: { semesterId: string; name: string; type: SpaceType },
  traceId: string,
) {
  if (actor.role !== 'TEACHER') denied();
  const { tenantId } = actor;
  await lockSemester(tx, tenantId, input.semesterId);
  const space = await tx.space.create({
    data: {
      ...input,
      tenantId,
      ownerId: actor.userId,
    },
    select: { id: true },
  });
  await openSpaceBalance(tx, tenantId, space.id, input.type);
  await appendAudit(tx, 'SPACE_CREATED', traceId, tenantId, actor.userId, space.id);
  return space;
}

export async function teacherSpace(tx: Tx, actor: SessionUser, spaceId: string) {
  if (actor.role !== 'TEACHER') denied();
  const space = await lockSpace(tx, actor.tenantId, spaceId);
  if (space.ownerId !== actor.userId) denied();
  return space;
}

function parseRoster(input: RosterImport) {
  if (typeof input !== 'string' && 'rows' in input) return input.rows;
  const csv = (typeof input === 'string' ? input : input.csv).replace(/^\uFEFF/, '').trim();
  const lines = csv.split(/\r?\n/);
  if (/^(学号[,，]姓名|studentNumber,name)$/.test(lines[0]!.trim())) lines.shift();
  const rows = lines.map((line) => {
    const match =
      /^\s*(?:"([A-Za-z0-9_-]{2,24})"|([A-Za-z0-9_-]{2,24}))\s*[,，]\s*(?:"((?:[^"]|"")*)"|([^",，]*))\s*$/.exec(
        line,
      );
    if (!match) throw new ApiError(400, 'INVALID_ROSTER');
    return {
      studentNumber: match[1] ?? match[2],
      name: (match[3] ?? match[4]!).replaceAll('""', '"'),
    };
  });
  const result = RosterRowsSchema.safeParse(rows);
  if (!result.success) throw new ApiError(400, 'INVALID_ROSTER');
  return result.data;
}

export async function importRoster(
  tx: Tx,
  actor: SessionUser,
  spaceId: string,
  input: RosterImport,
  traceId: string,
) {
  await teacherSpace(tx, actor, spaceId);
  const rows = [...parseRoster(input)].sort((a, b) =>
    a.studentNumber < b.studentNumber ? -1 : a.studentNumber > b.studentNumber ? 1 : 0,
  );
  const numbers = rows.map((r) => r.studentNumber);
  if (new Set(numbers).size !== rows.length) conflict('DUPLICATE_STUDENT_NUMBER');
  const { tenantId } = actor;
  // Roster registration never issues a shared credential. A managed account can be provisioned independently.
  await tx.user.createMany({
    data: rows.map((r) => ({
      tenantId,
      account: r.studentNumber,
      displayName: r.name,
      passwordHash: 'UNPROVISIONED',
      role: 'STUDENT',
    })),
    skipDuplicates: true,
  });
  const users = await tx.user.findMany({
    where: { tenantId, account: { in: numbers } },
    select: { id: true, account: true, role: true, status: true },
  });
  if (
    users.length !== rows.length ||
    users.some((u) => u.role !== 'STUDENT' || u.status !== 'ACTIVE')
  )
    conflict('STUDENT_ACCOUNT_REQUIRED');
  const members = users.map((u) => ({ tenantId, spaceId, userId: u.id }));
  if (
    await tx.spaceMember.count({
      where: { tenantId, spaceId, userId: { in: users.map((u) => u.id) } },
    })
  )
    conflict('DUPLICATE_STUDENT_NUMBER');
  await tx.spaceMember.createMany({ data: members });
  await openMemberWallets(tx, actor, spaceId, users, traceId);
  return { imported: rows.length };
}

const inFlight = ['QUEUED', 'RUNNING', 'TRANSFERRING', 'UNKNOWN_TIMEOUT'] as const;
async function hasOpenWork(tx: Tx, tenantId: string, spaceId: string, studentId?: string) {
  const where = { tenantId, spaceId, studentId, status: { in: [...inFlight] } };
  return !!((await tx.workflowRun.count({ where })) || (await tx.generationTask.count({ where })));
}

export async function completeExit(
  tx: Tx,
  space: LockedSpace,
  tenantId: string,
  userId: string,
  actorId: string,
  traceId: string,
) {
  const key = { tenantId, spaceId: space.id, userId };
  const member = await tx.spaceMember.findUniqueOrThrow({
    where: { tenantId_spaceId_userId: key },
    include: { wallet: true, user: { select: { status: true } } },
  });
  if (
    member.status !== 'PENDING_EXIT' ||
    member.taskFrozenPoints ||
    (await hasOpenWork(tx, tenantId, space.id, userId))
  )
    return member.status;
  await returnMemberFunds(tx, space, member, key, actorId, traceId);
  await tx.spaceMember.update({ where: { id: member.id }, data: { status: 'EXITED' } });
  return 'EXITED';
}

export async function exitSpace(tx: Tx, actor: SessionUser, spaceId: string, traceId: string) {
  if (actor.role !== 'STUDENT') denied();
  const { tenantId, userId } = actor;
  const space = await lockFundingSpace(tx, tenantId, spaceId);
  const member = await lockMember(tx, { tenantId, spaceId, userId });
  if (member.status === 'ACTIVE') {
    await tx.spaceMember.update({ where: { id: member.id }, data: { status: 'PENDING_EXIT' } });
    await appendAudit(tx, 'EXIT_REQUESTED', traceId, tenantId, userId, spaceId);
  }
  const status = await completeExit(tx, space, tenantId, userId, userId, traceId);
  if (status === 'ARCHIVED') denied();
  if (status === 'ACTIVE') throw new Error('Exit transition did not start');
  return { status };
}

export async function archiveSpace(
  tx: Tx,
  actor: SessionUser,
  spaceId: string,
  reason: string,
  traceId: string,
) {
  if (actor.role !== 'SCHOOL_ADMIN') denied();
  const { tenantId } = actor;
  const space = await lockFundingSpace(tx, tenantId, spaceId, true);
  if (space.status === 'ARCHIVED') return { id: spaceId };
  await tx.$queryRaw`SELECT id FROM "SpaceMember" WHERE "tenantId"=${tenantId} AND "spaceId"=${spaceId} ORDER BY id FOR UPDATE`;
  if (
    space.frozenPoints ||
    (await hasOpenWork(tx, tenantId, spaceId)) ||
    (await tx.spaceMember.count({ where: { tenantId, spaceId, taskFrozenPoints: { gt: 0 } } }))
  )
    conflict('SPACE_IN_FLIGHT');
  await returnSpaceFunds(tx, tenantId, space, actor.userId, reason, traceId);
  await tx.spaceMember.updateMany({
    where: { tenantId, spaceId, status: 'ACTIVE' },
    data: { status: 'ARCHIVED' },
  });
  await tx.spaceMember.updateMany({
    where: { tenantId, spaceId, status: 'PENDING_EXIT' },
    data: { status: 'EXITED' },
  });
  await tx.space.update({ where: { tenantId, id: spaceId }, data: { status: 'ARCHIVED' } });
  await tx.assignment.updateMany({ where: { tenantId, spaceId }, data: { isOpen: false } });
  return { id: spaceId };
}
