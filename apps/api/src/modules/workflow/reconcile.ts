import type { ProviderDecision, SessionUser } from '@campus-ai/shared';
import { appendAudit } from '../observability-audit/audit.js';
import { denied } from '../auth-edu/session.js';
import { conflict, type Tx } from '../ledger/locks.js';
import { databaseTime, wakeNode } from './execution.js';
import { finalizeNode, lockAccounting } from './finalize.js';

export async function reconcileNode(
  tx: Tx,
  actor: SessionUser,
  ticketId: string,
  nodeId: string,
  decision: ProviderDecision,
  traceId: string,
) {
  if (actor.role !== 'PLATFORM_OPS') denied();
  const { tenantId } = actor;
  const [ticket] = await tx.$queryRaw<
    { targetTaskId: string }[]
  >`SELECT "targetTaskId" FROM "OpsTicket"
    WHERE id=${ticketId} AND "tenantId"=${tenantId} AND "operatorId"=${actor.userId} AND status='OPEN' FOR SHARE`;
  if (!ticket) denied();
  const runId = ticket.targetTaskId;
  const { run } = await lockAccounting(tx, tenantId, runId);
  const node = run.nodes.find((n) => n.id === nodeId);
  if (!node) denied();
  if (run.accountingFinalized || node.accountingFinalized) return { id: nodeId };
  const now = await databaseTime(tx);
  if (
    node.status !== 'UNKNOWN_TIMEOUT' ||
    decision.logicalAttempt !== node.logicalAttempt ||
    decision.evidenceVersion !== node.evidenceVersion
  )
    conflict('STALE_RECONCILIATION');
  if (node.transferLeaseExpiresAt && node.transferLeaseExpiresAt > now) conflict('ACTIVE_TRANSFER');
  if (
    node.upstreamTaskId &&
    decision.upstreamTaskId &&
    node.upstreamTaskId !== decision.upstreamTaskId
  )
    conflict('UPSTREAM_ID_MISMATCH');
  if (decision.outcome !== 'CONFIRMED_SUCCESS') {
    const result = await finalizeNode(tx, {
      tenantId,
      runId,
      nodeId,
      traceId,
      authoritative: true,
      evidence: decision.outcome,
    });
    if (!result.posted) conflict('UNRESOLVED_DELIVERY');
  } else {
    if (!node.transferPlan && !node.upstreamTaskId && !decision.upstreamTaskId)
      conflict('UPSTREAM_ID_REQUIRED');
    // A manual success still needs verified bytes before any settlement.
    const status = node.transferPlan ? 'TRANSFERRING' : 'RUNNING';
    await tx.nodeRun.update({
      where: { id: nodeId },
      data: {
        status,
        conflictDetected: false,
        evidenceVersion: { increment: 1 },
        upstreamTaskId: node.upstreamTaskId ?? decision.upstreamTaskId,
        workerLeaseExpiresAt: null,
        workerLeaseOwner: null,
      },
    });
    await tx.workflowRun.update({ where: { id: runId }, data: { status } });
    await wakeNode(tx, node, traceId);
  }
  await tx.reconciliationAlert.create({
    data: {
      tenantId,
      nodeRunId: nodeId,
      traceId,
      resolvedAt: now,
      reason: 'MANUAL ' + ticketId + ' ' + decision.outcome + ' ' + decision.reason,
    },
  });
  await appendAudit(tx, 'PROVIDER_RECONCILED', traceId, tenantId, actor.userId, nodeId);
  return { id: nodeId };
}
