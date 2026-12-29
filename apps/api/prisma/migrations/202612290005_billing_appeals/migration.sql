BEGIN;

CREATE TYPE "AppealStatus" AS ENUM ('OPEN', 'ACCEPTED', 'RESOLVED');
CREATE TABLE "BillingAppeal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "reason" VARCHAR(500) NOT NULL,
    "status" "AppealStatus" NOT NULL DEFAULT 'OPEN',
    "result" VARCHAR(500),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acceptedAt" TIMESTAMP(3),
    "acceptedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "resolvedBy" TEXT,
    CONSTRAINT "BillingAppeal_tenantId_runId_fkey"
      FOREIGN KEY ("tenantId", "runId") REFERENCES "WorkflowRun"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BillingAppeal_tenantId_acceptedBy_fkey"
      FOREIGN KEY ("tenantId", "acceptedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BillingAppeal_tenantId_resolvedBy_fkey"
      FOREIGN KEY ("tenantId", "resolvedBy") REFERENCES "User"("tenantId", "id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "BillingAppeal_progress" CHECK (
      btrim("reason") <> '' AND
      (("status" <> 'OPEN') = ("acceptedAt" IS NOT NULL)) AND
      (("status" <> 'OPEN') = ("acceptedBy" IS NOT NULL)) AND
      (("status" = 'RESOLVED') = ("resolvedAt" IS NOT NULL)) AND
      (("status" = 'RESOLVED') = ("resolvedBy" IS NOT NULL)) AND
      (("status" = 'RESOLVED') = ("result" IS NOT NULL)) AND
      ("result" IS NULL OR btrim("result") <> '')
    )
);
CREATE UNIQUE INDEX "BillingAppeal_tenantId_runId_key" ON "BillingAppeal"("tenantId", "runId");
CREATE INDEX "BillingAppeal_tenantId_createdAt_idx" ON "BillingAppeal"("tenantId", "createdAt");
COMMIT;