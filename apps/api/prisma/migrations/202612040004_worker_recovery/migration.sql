BEGIN;
ALTER TABLE "TransactionalOutbox" ADD COLUMN "enqueueUncertain" boolean NOT NULL DEFAULT false;
-- Prisma maps timestamp-without-time-zone to UTC. Raw admissions and database defaults must agree.
ALTER TABLE "TransactionalOutbox"
  ALTER COLUMN "availableAt" SET DEFAULT timezone('UTC', now()),
  ALTER COLUMN "createdAt" SET DEFAULT timezone('UTC', now());
ALTER TABLE "WorkflowRun" ALTER COLUMN "enqueuedAt" SET DEFAULT timezone('UTC', now());
ALTER TABLE "NodeRun"
  ADD COLUMN "transferPlan" jsonb,
  ADD COLUMN "deliveryPoints" integer CHECK ("deliveryPoints" >= 0),
  ADD COLUMN "transferStartedAt" timestamp(3),
  ADD COLUMN "evidenceVersion" integer NOT NULL DEFAULT 0,
  ADD COLUMN "retryUnsubmitted" boolean NOT NULL DEFAULT false;
CREATE INDEX "ProviderCallbackLog_attempt" ON "ProviderCallbackLog" ("nodeRunId", "logicalAttempt");
CREATE INDEX "NodeRun_patrol" ON "NodeRun" ("tenantId", status, "nextRetryAt") WHERE "isActiveAttempt" AND NOT "accountingFinalized";
COMMIT;
