BEGIN;

-- CreateEnum
CREATE TYPE "SpaceType" AS ENUM ('COURSE', 'PROJECT');

-- CreateEnum
CREATE TYPE "SpaceStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('QUEUED', 'RUNNING', 'TRANSFERRING', 'SUCCEEDED', 'PARTIAL_SUCCEEDED', 'FAILED', 'CANCELLED', 'UNKNOWN_TIMEOUT');

-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED', 'DEAD_LETTER');

-- CreateTable
CREATE TABLE "Tenant" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Tenant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SemesterBudget" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "termCode" TEXT NOT NULL,
    "totalPoolPoints" BIGINT NOT NULL,
    "regularAvailPoints" BIGINT NOT NULL,
    "reserveAvailPoints" BIGINT NOT NULL,
    "isPausedByAdmin" BOOLEAN NOT NULL DEFAULT false,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SemesterBudget_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Space" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "semesterId" TEXT NOT NULL,
    "type" "SpaceType" NOT NULL,
    "status" "SpaceStatus" NOT NULL DEFAULT 'ACTIVE',
    "name" TEXT NOT NULL,
    "budgetPoints" BIGINT NOT NULL DEFAULT 0,
    "frozenPoints" BIGINT NOT NULL DEFAULT 0,
    "settledPoints" BIGINT NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Space_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GenerationTask" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT NOT NULL,
    "studentId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "TaskStatus" NOT NULL DEFAULT 'QUEUED',
    "frozenPoints" INTEGER NOT NULL,
    "settledPoints" INTEGER NOT NULL DEFAULT 0,
    "releasedPoints" INTEGER NOT NULL DEFAULT 0,
    "upstreamTaskId" TEXT,
    "enqueuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GenerationTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletLedgerEntry" (
    "id" BIGSERIAL NOT NULL,
    "tenantId" TEXT NOT NULL,
    "spaceId" TEXT,
    "actorId" TEXT NOT NULL,
    "targetStudent" TEXT,
    "taskId" TEXT,
    "eventType" TEXT NOT NULL,
    "deltaPoints" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "approver" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TransactionalOutbox" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "aggregateType" TEXT NOT NULL,
    "aggregateId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransactionalOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Tenant_code_key" ON "Tenant"("code");

-- CreateIndex
CREATE UNIQUE INDEX "SemesterBudget_tenantId_termCode_key" ON "SemesterBudget"("tenantId", "termCode");

-- CreateIndex
CREATE INDEX "Space_tenantId_semesterId_idx" ON "Space"("tenantId", "semesterId");

-- CreateIndex
CREATE INDEX "GenerationTask_tenantId_studentId_status_idx" ON "GenerationTask"("tenantId", "studentId", "status");

-- CreateIndex
CREATE INDEX "GenerationTask_status_enqueuedAt_idx" ON "GenerationTask"("status", "enqueuedAt");

-- CreateIndex
CREATE UNIQUE INDEX "GenerationTask_tenantId_spaceId_studentId_idempotencyKey_key" ON "GenerationTask"("tenantId", "spaceId", "studentId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "WalletLedgerEntry_tenantId_spaceId_createdAt_idx" ON "WalletLedgerEntry"("tenantId", "spaceId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletLedgerEntry_tenantId_taskId_idx" ON "WalletLedgerEntry"("tenantId", "taskId");

-- CreateIndex
CREATE INDEX "TransactionalOutbox_status_availableAt_idx" ON "TransactionalOutbox"("status", "availableAt");

-- AddForeignKey
ALTER TABLE "SemesterBudget" ADD CONSTRAINT "SemesterBudget_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Space" ADD CONSTRAINT "Space_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Space" ADD CONSTRAINT "Space_semesterId_fkey" FOREIGN KEY ("semesterId") REFERENCES "SemesterBudget"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GenerationTask" ADD CONSTRAINT "GenerationTask_spaceId_fkey" FOREIGN KEY ("spaceId") REFERENCES "Space"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
