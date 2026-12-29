import type { PrismaClient } from '@prisma/client';
import type { AiProviderAdapter, StorageAdapter } from '@campus-ai/shared';
import {
  claimNode,
  deferWork,
  finalizeNode,
  GatewayError,
  saveUpstream,
  prepareSubmission,
  withWork,
  WORKER_LEASE_MS,
  type Work,
} from '@campus-ai/api/worker';
import { eventNode } from './relay.js';
import { planDelivery, transfer, type TransferLimits } from './transfer.js';

export class Consumer {
  constructor(
    readonly db: PrismaClient,
    readonly provider: AiProviderAdapter,
    readonly storage: StorageAdapter,
    readonly owner: string,
    readonly account = provider.provider as string,
    readonly retryMs = 2_000,
    readonly limits?: TransferLimits,
  ) {}
  async consume(outboxId: string) {
    const event = await this.db.transactionalOutbox.findUniqueOrThrow({ where: { id: outboxId } });
    const nodeId = eventNode(event);
    if (!nodeId) throw new Error('Outbox event has no executable node');
    return this.execute(event.tenantId, nodeId);
  }
  async execute(tenantId: string, nodeId: string) {
    const work = await claimNode(this.db, tenantId, nodeId, this.owner, this.account);
    if (!work) return false;
    if (work.action === 'cancel') await this.fail(work, true);
    else if (work.action === 'transfer')
      await transfer(this.db, this.storage, work, this.retryMs, this.limits);
    else await this.contactProvider(work);
    return true;
  }
  // Provider deadlines and multi-image batches can outlive one worker lease.
  // Never reacquire an expired lease or renew across a conflicting callback.
  private async keepLease<T>(work: Work, request: () => Promise<T>) {
    let renewal: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (!renewal)
        renewal = withWork(this.db, work, (tx, node, now) =>
          tx.nodeRun.update({
            where: { id: node.id },
            data: { workerLeaseExpiresAt: new Date(now.getTime() + WORKER_LEASE_MS) },
            select: { id: true },
          }),
        )
          .catch(() => null)
          .finally(() => {
            renewal = undefined;
          });
    }, WORKER_LEASE_MS / 3);
    try {
      return await request();
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }
  private async contactProvider(work: Work) {
    const { db, provider } = this;
    let id = work.node.upstreamTaskId;
    let result;
    try {
      if (!id) {
        let receipt = work.action === 'recover' ? await provider.findByKey?.(work.request) : null;
        if (!receipt) {
          if (
            work.action === 'recover' &&
            (!provider.idempotentSubmit || work.node.cancelRequested)
          ) {
            await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'UNCONFIRMED_PROVIDER_ACCEPTANCE');
            return;
          }
          const input = await prepareSubmission(db, this.storage, work);
          if (!input) {
            if (work.action === 'submit') await this.fail(work, false);
            else
              await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'UNCONFIRMED_PROVIDER_ACCEPTANCE');
            return;
          }
          receipt = await this.keepLease(work, () => provider.submit(input));
        }
        // An inconclusive POST has no confirmed upstream identity. A later signed callback can bind it.
        if (receipt.status === 'UNKNOWN' && !provider.idempotentSubmit) {
          await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'UNCONFIRMED_PROVIDER_ACCEPTANCE');
          return;
        }
        id = receipt.upstreamTaskId;
        if (!(await saveUpstream(db, work, id))) return;
      }
      const taskId = id;
      result = await this.keepLease(work, async () => {
        if (work.node.cancelRequested) await provider.cancelTask(taskId);
        return provider.pollTask(taskId, {
          unitPricePoints: work.request.unitPricePoints!,
          traceId: work.run.traceId,
          category: work.request.category,
          requireFresh:
            work.node.conflictDetected ||
            work.node.evidenceVersion > 0 ||
            work.node.status === 'UNKNOWN_TIMEOUT' ||
            work.node.cancelRequested,
        });
      });
    } catch (error) {
      if (
        error instanceof GatewayError &&
        error.code === 'UPSTREAM_REJECTED' &&
        !id &&
        work.action === 'submit'
      ) {
        await this.fail(work, false);
      } else {
        const knownUnsubmitted =
          !id &&
          work.action === 'submit' &&
          error instanceof GatewayError &&
          ['RATE_LIMITED', 'CIRCUIT_OPEN'].includes(error.code);
        await this.retry(work, 'RETRY_WAIT', knownUnsubmitted);
      }
      return;
    }
    if (result.upstreamTaskId !== id || result.status === 'UNKNOWN') {
      await deferWork(
        db,
        work,
        'UNKNOWN_TIMEOUT',
        null,
        result.errorCode === 'DISPUTED_PROVIDER_CHARGE'
          ? 'DISPUTED_PROVIDER_CHARGE'
          : 'PROVIDER_OUTCOME_UNKNOWN',
      );
    } else if (result.status === 'FAILED' || result.status === 'TIMEOUT') {
      // A failed batch can still contain paid units. Do not infer a refund split.
      if (
        result.deliveredUnits?.length ||
        result.artifactUrls?.length ||
        result.errorCode === 'PARTIAL_FAILURE' ||
        (result.actualPoints !== undefined && result.actualPoints !== 0)
      ) {
        await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'DISPUTED_PROVIDER_CHARGE');
      } else {
        await this.fail(work, result.errorCode === 'CANCELLED');
      }
    } else if (result.status === 'SUCCEEDED') {
      const delivery = await planDelivery(db, work, result);
      if (delivery) await transfer(db, this.storage, delivery, this.retryMs, this.limits);
      else await deferWork(db, work, 'UNKNOWN_TIMEOUT', null, 'INCOMPLETE_PROVIDER_DELIVERY');
    } else {
      await this.retry(work, 'RUNNING');
    }
  }
  private async retry(work: Work, status: 'RETRY_WAIT' | 'RUNNING', unsubmitted = false) {
    // Stop fast queue retries after a day. Reconciliation can still obtain fresh evidence.
    if (Date.now() - work.run.enqueuedAt.getTime() >= 24 * 60 * 60 * 1000) {
      if (unsubmitted) return this.fail(work, false);
      return deferWork(this.db, work, 'UNKNOWN_TIMEOUT', null, 'PROVIDER_DEADLINE_EXCEEDED');
    }
    return deferWork(this.db, work, status, this.retryMs, undefined, unsubmitted);
  }
  private fail(work: Work, cancelled: boolean) {
    return this.db.$transaction((tx) =>
      finalizeNode(tx, {
        tenantId: work.node.tenantId,
        runId: work.run.id,
        nodeId: work.node.id,
        traceId: work.run.traceId,
        fence: work.fence,
        onlyUnsubmitted: work.action === 'cancel',
        authoritative: true,
        evidence: cancelled ? 'CONFIRMED_CANCEL' : 'CONFIRMED_FAILURE',
      }),
    );
  }
}
