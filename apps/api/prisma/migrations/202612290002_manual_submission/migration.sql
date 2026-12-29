ALTER TABLE "Assignment" ADD COLUMN "manualSubmission" BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX "Submission_tenantId_workflowRunId_idx" ON "Submission" ("tenantId", "workflowRunId");
