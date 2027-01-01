-- Additive migration. Existing tickets and memberships acquire no new rights.
ALTER TABLE "Assignment"
  ADD COLUMN "requirements" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "dueAt" TIMESTAMP(3),
  ADD COLUMN "stage" VARCHAR(60),
  ADD COLUMN "limits" JSONB;
ALTER TABLE "SpaceMember" ADD COLUMN "groupName" VARCHAR(80);
ALTER TABLE "SemesterBudget" ADD COLUMN "policy" JSONB;
ALTER TABLE "OpsTicket"
  ADD COLUMN "assetReadUntil" TIMESTAMP(3),
  ADD COLUMN "approvedAssetId" TEXT,
  ADD COLUMN "consentingUserId" TEXT,
  ADD CONSTRAINT "OpsTicket_ownerConsent" CHECK (
    num_nonnulls("assetReadUntil","approvedAssetId","consentingUserId") IN (0, 3)
  ),
  ADD CONSTRAINT "OpsTicket_owner_fk" FOREIGN KEY ("tenantId","consentingUserId") REFERENCES "User"("tenantId","id") ON DELETE RESTRICT;
ALTER TABLE "AuditLog" ADD COLUMN "reason" TEXT;
CREATE INDEX "WorkflowRun_student_assignment_enqueued" ON "WorkflowRun" ("tenantId","studentId","assignmentId","enqueuedAt");
