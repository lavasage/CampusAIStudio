import type { Prisma } from '@prisma/client';

export function appendAudit(
  db: Prisma.TransactionClient,
  action: string,
  traceId: string,
  tenantId?: string,
  actorId?: string,
  resourceId?: string,
) {
  return db.auditLog.create({ data: { action, traceId, tenantId, actorId, resourceId } });
}
