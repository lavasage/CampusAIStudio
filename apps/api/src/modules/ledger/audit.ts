import { COPY } from '@campus-ai/shared';
import { Prisma } from '@prisma/client';
import type { LedgerQuery, LedgerRow, SessionUser } from '@campus-ai/shared';
import { denied } from '../auth-edu/session.js';
import { spaceReadScope } from '../auth-edu/access.js';
import type { Tx } from './locks.js';

async function requireAuditTicket(tx: Tx, actor: SessionUser, query: LedgerQuery) {
  const { tenantId } = actor;
  if (!query.taskId || query.q || query.spaceId) denied();
  if (
    !(await tx.opsTicket.count({
      where: { tenantId, operatorId: actor.userId, targetTaskId: query.taskId, status: 'OPEN' },
    }))
  )
    denied();
}

function auditFilters(query: LedgerQuery, filters: Prisma.Sql[]) {
  if (query.from) filters.push(Prisma.sql`e."createdAt">=${new Date(query.from)}`);
  if (query.until) filters.push(Prisma.sql`e."createdAt"<${new Date(query.until)}`);
  if (query.spaceId) filters.push(Prisma.sql`e."spaceId"=${query.spaceId}`);
  if (query.actorId) filters.push(Prisma.sql`e."actorId"=${query.actorId}`);
  if (query.eventType) filters.push(Prisma.sql`e."eventType"=${query.eventType}`);
  if (query.studentNumber)
    filters.push(Prisma.sql`coalesce(u.account,e."targetStudent")=${query.studentNumber}`);
  if (query.taskId) filters.push(Prisma.sql`e."taskId"=${query.taskId}`);
}
export async function auditRows(
  tx: Tx,
  actor: SessionUser,
  query: LedgerQuery,
): Promise<LedgerRow[]> {
  const { tenantId } = actor;
  const filters = [Prisma.sql`e."tenantId"=${tenantId}`];
  const restricted = actor.role === 'STUDENT' || actor.role === 'PLATFORM_OPS';
  switch (actor.role) {
    case 'SCHOOL_ADMIN':
      break;
    case 'TEACHER':
      filters.push(spaceReadScope(actor));
      break;
    case 'STUDENT':
      filters.push(spaceReadScope(actor), Prisma.sql`e."targetStudent"=${actor.userId}`);
      break;
    case 'PLATFORM_OPS':
      await requireAuditTicket(tx, actor, query);
      filters.push(Prisma.sql`EXISTS(SELECT 1 FROM "OpsTicket" t WHERE t."tenantId"=e."tenantId" AND t."targetTaskId"=e."taskId"
        AND t."operatorId"=${actor.userId} AND t.status='OPEN')`);
      break;
    case 'TA':
    default:
      denied();
  }
  auditFilters(query, filters);
  if (restricted && (query.actorId || query.studentNumber)) denied();
  const reason = restricted ? Prisma.sql`''` : Prisma.sql`e.reason`;
  const actorJoin = !restricted
    ? Prisma.sql`LEFT JOIN "User" op ON (op."tenantId",op.id)=(e."tenantId",e."actorId")`
    : Prisma.empty;
  if (query.q)
    filters.push(Prisma.sql`strpos(lower(concat_ws(' ',e."taskId",e."eventType",
    coalesce(${JSON.stringify(COPY.campus.ledgerEvents)}::jsonb ->> e."eventType", ${COPY.campus.otherLedgerEvent}),
    ${JSON.stringify(COPY.campus.ledgerReasons)}::jsonb -> e."eventType" ->> ${reason}, ${reason},s.name,
    ${restricted ? Prisma.sql`''` : Prisma.sql`concat_ws(' ',e."actorId",CASE WHEN e."actorId"='SYSTEM' THEN ${COPY.campus.systemActor} END,u.account,e.approver,concat_ws(' · ',op."displayName",op.account))`})),lower(${query.q}))>0`);
  const order = {
    time_desc: Prisma.sql`e."createdAt" DESC, e.id DESC`,
    amount_asc: Prisma.sql`"signedPoints" ASC,e.id DESC`,
    amount_desc: Prisma.sql`"signedPoints" DESC,e.id DESC`,
    consumed_asc: Prisma.sql`"consumedPoints" ASC,e.id DESC`,
    consumed_desc: Prisma.sql`"consumedPoints" DESC,e.id DESC`,
  }[query.sort ?? 'time_desc'];
  const rows = await tx.$queryRaw<(Omit<LedgerRow, 'createdAt'> & { createdAt: Date })[]>`
    SELECT e.id::text,e."createdAt",e."spaceId",s.name AS "spaceName",coalesce(e."semesterId",s."semesterId") AS "semesterId",
      e."actorId",${restricted ? Prisma.sql`NULL::text` : Prisma.sql`op.account`} AS "actorAccount",
      e."eventType",e."deltaPoints",e."taskId",e."targetStudent",coalesce(u.account,e."targetStudent") AS "studentNumber",
      ${reason} AS reason,e.approver,e."traceId",e."reversalOfEntryId"::text,e."operationKey",
      CASE WHEN e."eventType" IN ('FROZEN','ADDITIONAL_HOLD','SETTLED','ADMIN_FROZEN','SPACE_ARCHIVED') THEN -e."deltaPoints"
        WHEN e."eventType"='REVERSED' AND orig."eventType" IN ('FROZEN','SETTLED','ADMIN_FROZEN','SPACE_ARCHIVED') THEN -e."deltaPoints"
        ELSE e."deltaPoints" END AS "signedPoints",
      CASE WHEN e."eventType"='SETTLED' OR (e."eventType"='REVERSED' AND orig."eventType"='SETTLED')
        THEN e."deltaPoints" ELSE 0 END AS "consumedPoints"
    FROM "WalletLedgerEntry" e LEFT JOIN "Space" s ON (s."tenantId",s.id)=(e."tenantId",e."spaceId")
    LEFT JOIN "User" u ON (u."tenantId",u.id)=(e."tenantId",e."targetStudent")
    ${actorJoin}
    LEFT JOIN "WalletLedgerEntry" orig ON (orig."tenantId",orig.id)=(e."tenantId",e."reversalOfEntryId")
    WHERE ${Prisma.join(filters, ' AND ')} ORDER BY ${order}`;
  return rows.map((row) => ({
    ...row,
    ...(actor.role === 'PLATFORM_OPS' ? { spaceName: null, spaceId: null, semesterId: null } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(restricted
      ? {
          actorId: '',
          approver: null,
          traceId: null,
          operationKey: null,
          studentNumber: null,
          targetStudent: null,
          reason: '',
        }
      : {}),
  }));
}

const columns: [keyof LedgerRow, string][] = [
  ['id', COPY.csvColumns.id],
  ['createdAt', COPY.csvColumns.createdAt],
  ['spaceName', COPY.csvColumns.spaceName],
  ['actorId', COPY.csvColumns.actorId],
  ['eventType', COPY.csvColumns.eventType],
  ['deltaPoints', COPY.csvColumns.deltaPoints],
  ['taskId', COPY.csvColumns.taskId],
  ['studentNumber', COPY.csvColumns.studentNumber],
  ['reason', COPY.csvColumns.reason],
  ['signedPoints', COPY.csvColumns.signedPoints],
  ['consumedPoints', COPY.csvColumns.consumedPoints],
  ['approver', COPY.csvColumns.approver],
  ['traceId', COPY.csvColumns.traceId],
  ['operationKey', COPY.csvColumns.operationKey],
  ['reversalOfEntryId', COPY.csvColumns.reversalOfEntryId],
  ['semesterId', COPY.csvColumns.semesterId],
  ['spaceId', COPY.csvColumns.spaceId],
];
export function csvCell(value: string | number | null) {
  const raw = String(value ?? '');
  const safe = typeof value === 'string' && /^\s*[=+\-@]/u.test(raw) ? "'" + raw : raw;
  return '"' + safe.replaceAll('"', '""') + '"';
}
export function ledgerCsv(rows: LedgerRow[]) {
  return (
    '\uFEFF' +
    [
      columns.map(([, title]) => csvCell(title)).join(','),
      ...rows.map((row) => columns.map(([key]) => csvCell(row[key])).join(',')),
    ].join('\r\n')
  );
}
