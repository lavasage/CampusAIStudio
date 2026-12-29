BEGIN;

-- CreateEnum
CREATE TYPE "Role" AS ENUM ('SCHOOL_ADMIN', 'TEACHER', 'TA', 'STUDENT', 'PLATFORM_OPS');

-- CreateEnum
CREATE TYPE "AccountStatus" AS ENUM ('ACTIVE', 'DISABLED');

-- CreateEnum
CREATE TYPE "MemberStatus" AS ENUM ('ACTIVE', 'PENDING_EXIT', 'EXITED');

-- CreateEnum
CREATE TYPE "BillingUnit" AS ENUM ('PER_STEP', 'WHOLE_ORDER');

-- CreateEnum
CREATE TYPE "NodeStatus" AS ENUM ('QUEUED', 'RUNNING', 'RETRY_WAIT', 'TRANSFERRING', 'DELIVERED_PENDING_FINAL', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN_TIMEOUT');

-- CreateEnum
CREATE TYPE "SettlementSubstatus" AS ENUM ('NORMAL', 'FEE_RECONCILIATION_REQUIRED');

-- CreateEnum
CREATE TYPE "RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "TicketStatus" AS ENUM ('OPEN', 'CLOSED');

-- DropForeignKey
ALTER TABLE "Space" DROP CONSTRAINT "Space_semesterId_fkey";

-- DropForeignKey
ALTER TABLE "GenerationTask" DROP CONSTRAINT "GenerationTask_spaceId_fkey";

-- AlterTable
ALTER TABLE "Space" ADD COLUMN     "ownerId" TEXT;

-- AlterTable
ALTER TABLE "WalletLedgerEntry" ADD COLUMN     "operationKey" TEXT,
ADD COLUMN     "reversalOfEntryId" BIGINT,
ADD COLUMN     "traceId" TEXT;

-- AlterTable
ALTER TABLE "TransactionalOutbox" ADD COLUMN     "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN     "leaseOwner" TEXT,
ADD COLUMN     "leaseToken" UUID,
ADD COLUMN     "traceId" TEXT;

-- CreateTable
CREATE TABLE "User" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "account" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "role" "Role" NOT NULL,
    "status" "AccountStatus" NOT NULL DEFAULT 'ACTIVE',
    "passwordHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" CHAR(64) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpaceHandover" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "previousOwnerId" TEXT NOT NULL,
    "newOwnerId" TEXT NOT NULL,
    "transferredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "handoverReadUntil" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpaceHandover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpaceBalance" (
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "unallocatedPoints" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "SpaceBalance_pkey" PRIMARY KEY ("tenantId","spaceId")
);

-- CreateTable
CREATE TABLE "SpaceMember" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "MemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "adminFrozenPoints" BIGINT NOT NULL DEFAULT 0,
    "taskFrozenPoints" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "SpaceMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MemberWallet" (
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "availablePoints" BIGINT NOT NULL DEFAULT 0,
    "settledPoints" BIGINT NOT NULL DEFAULT 0,
    "personalLimitPoints" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "MemberWallet_pkey" PRIMARY KEY ("tenantId","spaceId","userId")
);

-- CreateTable
CREATE TABLE "UserConcurrencyLock" (
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "inFlight" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "UserConcurrencyLock_pkey" PRIMARY KEY ("tenantId","userId")
);

-- CreateTable
CREATE TABLE "Assignment" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "isOpen" BOOLEAN NOT NULL DEFAULT true,
    "isClassroomMode" BOOLEAN NOT NULL DEFAULT false,
    "allowedModelIds" TEXT[],
    "billingUnit" "BillingUnit" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Assignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Submission" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "workflowRunId" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Submission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubmissionReview" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "reviewerId" TEXT NOT NULL,
    "score" INTEGER NOT NULL,
    "comment" TEXT NOT NULL,
    "recommended" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubmissionReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkflowRun" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "traceId" TEXT NOT NULL,
    "intentSnapshot" JSONB NOT NULL,
    "billingUnit" "BillingUnit" NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'QUEUED',
    "accountingFinalized" BOOLEAN NOT NULL DEFAULT false,
    "settlementSubstatus" "SettlementSubstatus" NOT NULL DEFAULT 'NORMAL',
    "frozenPoints" INTEGER NOT NULL DEFAULT 0,
    "settledPoints" INTEGER NOT NULL DEFAULT 0,
    "releasedPoints" INTEGER NOT NULL DEFAULT 0,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "enqueuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkflowRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NodeRun" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "workflowRunId" TEXT NOT NULL,
    "stepIndex" INTEGER NOT NULL,
    "modelId" TEXT NOT NULL,
    "status" "NodeStatus" NOT NULL DEFAULT 'QUEUED',
    "logicalAttempt" INTEGER NOT NULL DEFAULT 0,
    "clientRequestKey" TEXT,
    "isActiveAttempt" BOOLEAN NOT NULL DEFAULT true,
    "accountingFinalized" BOOLEAN NOT NULL DEFAULT false,
    "settlementSubstatus" "SettlementSubstatus" NOT NULL DEFAULT 'NORMAL',
    "frozenPoints" INTEGER NOT NULL DEFAULT 0,
    "settledPoints" INTEGER NOT NULL DEFAULT 0,
    "releasedPoints" INTEGER NOT NULL DEFAULT 0,
    "leaseEpoch" INTEGER NOT NULL DEFAULT 0,
    "workerLeaseOwner" TEXT,
    "workerLeaseExpiresAt" TIMESTAMP(3),
    "nextRetryAt" TIMESTAMP(3),
    "providerAccount" TEXT,
    "upstreamTaskId" TEXT,
    "plannedObjectKey" TEXT,
    "sourceSha256" CHAR(64),
    "sourceByteLength" BIGINT,
    "sourceExpiresAt" TIMESTAMP(3),
    "transferLeaseEpoch" INTEGER NOT NULL DEFAULT 0,
    "transferLeaseExpiresAt" TIMESTAMP(3),
    "conflictDetected" BOOLEAN NOT NULL DEFAULT false,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "NodeRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssetObject" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "nodeRunId" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "byteLength" BIGINT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "contentType" TEXT NOT NULL,
    "aigcMarked" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssetObject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BudgetSupplementRequest" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "registeredBy" TEXT NOT NULL,
    "responsibleTeacherId" TEXT NOT NULL,
    "approvedBy" TEXT,
    "requestedPoints" INTEGER NOT NULL,
    "evidence" TEXT NOT NULL,
    "status" "RequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "BudgetSupplementRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpsTicket" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "operatorId" TEXT NOT NULL,
    "targetTaskId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "TicketStatus" NOT NULL DEFAULT 'OPEN',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "OpsTicket_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LedgerReversal" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "operationKey" TEXT NOT NULL,
    "originalEntryId" BIGINT NOT NULL,
    "points" INTEGER NOT NULL,
    "traceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LedgerReversal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderCallbackLog" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "providerAccount" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "nodeRunId" TEXT NOT NULL,
    "logicalAttempt" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "traceId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderCallbackLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" BIGSERIAL NOT NULL,
    "tenantId" TEXT,
    "actorId" TEXT,
    "action" TEXT NOT NULL,
    "resourceId" TEXT,
    "traceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationRun" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    "traceId" TEXT NOT NULL,

    CONSTRAINT "ReconciliationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReconciliationAlert" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "nodeRunId" TEXT,
    "reconciliationRunId" TEXT,
    "reason" TEXT NOT NULL,
    "traceId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "ReconciliationAlert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PatrolLease" (
    "tenantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "leaseOwner" TEXT NOT NULL,
    "leaseToken" UUID NOT NULL,
    "leaseExpiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PatrolLease_pkey" PRIMARY KEY ("tenantId","name")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_tenantId_account_key" ON "User"("tenantId", "account");

-- CreateIndex
CREATE UNIQUE INDEX "User_tenantId_id_key" ON "User"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");

-- CreateIndex
CREATE INDEX "Session_tenantId_userId_expiresAt_idx" ON "Session"("tenantId", "userId", "expiresAt");

-- CreateIndex
CREATE INDEX "SpaceHandover_tenantId_spaceId_previousOwnerId_handoverRead_idx" ON "SpaceHandover"("tenantId", "spaceId", "previousOwnerId", "handoverReadUntil");

-- CreateIndex
CREATE UNIQUE INDEX "SpaceMember_tenantId_spaceId_userId_key" ON "SpaceMember"("tenantId", "spaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "SpaceMember_spaceId_userId_key" ON "SpaceMember"("spaceId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "Assignment_tenantId_spaceId_id_key" ON "Assignment"("tenantId", "spaceId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Submission_tenantId_spaceId_id_key" ON "Submission"("tenantId", "spaceId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "SubmissionReview_tenantId_spaceId_submissionId_key" ON "SubmissionReview"("tenantId", "spaceId", "submissionId");

-- CreateIndex
CREATE INDEX "WorkflowRun_tenantId_studentId_status_idx" ON "WorkflowRun"("tenantId", "studentId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_tenantId_spaceId_studentId_idempotencyKey_key" ON "WorkflowRun"("tenantId", "spaceId", "studentId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_tenantId_id_key" ON "WorkflowRun"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "WorkflowRun_tenantId_spaceId_assignmentId_studentId_id_key" ON "WorkflowRun"("tenantId", "spaceId", "assignmentId", "studentId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "NodeRun_clientRequestKey_key" ON "NodeRun"("clientRequestKey");

-- CreateIndex
CREATE INDEX "NodeRun_status_nextRetryAt_idx" ON "NodeRun"("status", "nextRetryAt");

-- CreateIndex
CREATE UNIQUE INDEX "NodeRun_tenantId_id_key" ON "NodeRun"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "AssetObject_objectKey_key" ON "AssetObject"("objectKey");

-- CreateIndex
CREATE INDEX "AssetObject_tenantId_nodeRunId_idx" ON "AssetObject"("tenantId", "nodeRunId");

-- CreateIndex
CREATE INDEX "BudgetSupplementRequest_tenantId_spaceId_status_idx" ON "BudgetSupplementRequest"("tenantId", "spaceId", "status");

-- CreateIndex
CREATE INDEX "OpsTicket_tenantId_operatorId_targetTaskId_status_idx" ON "OpsTicket"("tenantId", "operatorId", "targetTaskId", "status");

-- CreateIndex
CREATE INDEX "LedgerReversal_tenantId_originalEntryId_idx" ON "LedgerReversal"("tenantId", "originalEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "LedgerReversal_tenantId_operationKey_key" ON "LedgerReversal"("tenantId", "operationKey");

-- CreateIndex
CREATE UNIQUE INDEX "ProviderCallbackLog_tenantId_providerAccount_eventId_key" ON "ProviderCallbackLog"("tenantId", "providerAccount", "eventId");

-- CreateIndex
CREATE INDEX "AuditLog_tenantId_createdAt_idx" ON "AuditLog"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "AuditLog_traceId_idx" ON "AuditLog"("traceId");

-- CreateIndex
CREATE UNIQUE INDEX "ReconciliationRun_tenantId_id_key" ON "ReconciliationRun"("tenantId", "id");

-- CreateIndex
CREATE INDEX "ReconciliationAlert_tenantId_resolvedAt_idx" ON "ReconciliationAlert"("tenantId", "resolvedAt");

-- CreateIndex
CREATE UNIQUE INDEX "SemesterBudget_tenantId_id_key" ON "SemesterBudget"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Space_tenantId_id_key" ON "Space"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "WalletLedgerEntry_tenantId_id_key" ON "WalletLedgerEntry"("tenantId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "WalletLedgerEntry_tenantId_operationKey_key" ON "WalletLedgerEntry"("tenantId", "operationKey");

-- AddForeignKey
ALTER TABLE "Space" ADD CONSTRAINT "Space_tenantId_semesterId_fkey" FOREIGN KEY ("tenantId", "semesterId") REFERENCES "SemesterBudget"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Space" ADD CONSTRAINT "Space_tenantId_ownerId_fkey" FOREIGN KEY ("tenantId", "ownerId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GenerationTask" ADD CONSTRAINT "GenerationTask_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletLedgerEntry" ADD CONSTRAINT "WalletLedgerEntry_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletLedgerEntry" ADD CONSTRAINT "WalletLedgerEntry_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletLedgerEntry" ADD CONSTRAINT "WalletLedgerEntry_tenantId_reversalOfEntryId_fkey" FOREIGN KEY ("tenantId", "reversalOfEntryId") REFERENCES "WalletLedgerEntry"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransactionalOutbox" ADD CONSTRAINT "TransactionalOutbox_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceHandover" ADD CONSTRAINT "SpaceHandover_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceHandover" ADD CONSTRAINT "SpaceHandover_tenantId_previousOwnerId_fkey" FOREIGN KEY ("tenantId", "previousOwnerId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceHandover" ADD CONSTRAINT "SpaceHandover_tenantId_newOwnerId_fkey" FOREIGN KEY ("tenantId", "newOwnerId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceBalance" ADD CONSTRAINT "SpaceBalance_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceMember" ADD CONSTRAINT "SpaceMember_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpaceMember" ADD CONSTRAINT "SpaceMember_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MemberWallet" ADD CONSTRAINT "MemberWallet_tenantId_spaceId_userId_fkey" FOREIGN KEY ("tenantId", "spaceId", "userId") REFERENCES "SpaceMember"("tenantId", "spaceId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserConcurrencyLock" ADD CONSTRAINT "UserConcurrencyLock_tenantId_userId_fkey" FOREIGN KEY ("tenantId", "userId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Submission" ADD CONSTRAINT "Submission_tenantId_spaceId_assignmentId_fkey" FOREIGN KEY ("tenantId", "spaceId", "assignmentId") REFERENCES "Assignment"("tenantId", "spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Submission" ADD CONSTRAINT "Submission_tenantId_spaceId_studentId_fkey" FOREIGN KEY ("tenantId", "spaceId", "studentId") REFERENCES "SpaceMember"("tenantId", "spaceId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Submission" ADD CONSTRAINT "Submission_tenantId_spaceId_assignmentId_studentId_workflo_fkey" FOREIGN KEY ("tenantId", "spaceId", "assignmentId", "studentId", "workflowRunId") REFERENCES "WorkflowRun"("tenantId", "spaceId", "assignmentId", "studentId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubmissionReview" ADD CONSTRAINT "SubmissionReview_tenantId_spaceId_submissionId_fkey" FOREIGN KEY ("tenantId", "spaceId", "submissionId") REFERENCES "Submission"("tenantId", "spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubmissionReview" ADD CONSTRAINT "SubmissionReview_tenantId_reviewerId_fkey" FOREIGN KEY ("tenantId", "reviewerId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowRun" ADD CONSTRAINT "WorkflowRun_tenantId_spaceId_assignmentId_fkey" FOREIGN KEY ("tenantId", "spaceId", "assignmentId") REFERENCES "Assignment"("tenantId", "spaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkflowRun" ADD CONSTRAINT "WorkflowRun_tenantId_spaceId_studentId_fkey" FOREIGN KEY ("tenantId", "spaceId", "studentId") REFERENCES "SpaceMember"("tenantId", "spaceId", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NodeRun" ADD CONSTRAINT "NodeRun_tenantId_workflowRunId_fkey" FOREIGN KEY ("tenantId", "workflowRunId") REFERENCES "WorkflowRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssetObject" ADD CONSTRAINT "AssetObject_tenantId_nodeRunId_fkey" FOREIGN KEY ("tenantId", "nodeRunId") REFERENCES "NodeRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetSupplementRequest" ADD CONSTRAINT "BudgetSupplementRequest_tenantId_spaceId_fkey" FOREIGN KEY ("tenantId", "spaceId") REFERENCES "Space"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetSupplementRequest" ADD CONSTRAINT "BudgetSupplementRequest_tenantId_registeredBy_fkey" FOREIGN KEY ("tenantId", "registeredBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetSupplementRequest" ADD CONSTRAINT "BudgetSupplementRequest_tenantId_responsibleTeacherId_fkey" FOREIGN KEY ("tenantId", "responsibleTeacherId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BudgetSupplementRequest" ADD CONSTRAINT "BudgetSupplementRequest_tenantId_approvedBy_fkey" FOREIGN KEY ("tenantId", "approvedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsTicket" ADD CONSTRAINT "OpsTicket_tenantId_operatorId_fkey" FOREIGN KEY ("tenantId", "operatorId") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpsTicket" ADD CONSTRAINT "OpsTicket_tenantId_targetTaskId_fkey" FOREIGN KEY ("tenantId", "targetTaskId") REFERENCES "WorkflowRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LedgerReversal" ADD CONSTRAINT "LedgerReversal_tenantId_originalEntryId_fkey" FOREIGN KEY ("tenantId", "originalEntryId") REFERENCES "WalletLedgerEntry"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderCallbackLog" ADD CONSTRAINT "ProviderCallbackLog_tenantId_nodeRunId_fkey" FOREIGN KEY ("tenantId", "nodeRunId") REFERENCES "NodeRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationRun" ADD CONSTRAINT "ReconciliationRun_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationAlert" ADD CONSTRAINT "ReconciliationAlert_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationAlert" ADD CONSTRAINT "ReconciliationAlert_tenantId_nodeRunId_fkey" FOREIGN KEY ("tenantId", "nodeRunId") REFERENCES "NodeRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReconciliationAlert" ADD CONSTRAINT "ReconciliationAlert_tenantId_reconciliationRunId_fkey" FOREIGN KEY ("tenantId", "reconciliationRunId") REFERENCES "ReconciliationRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PatrolLease" ADD CONSTRAINT "PatrolLease_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
