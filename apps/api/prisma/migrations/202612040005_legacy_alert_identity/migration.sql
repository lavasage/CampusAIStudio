BEGIN;
CREATE UNIQUE INDEX "GenerationTask_tenantId_id_key" ON "GenerationTask" ("tenantId", id);
ALTER TABLE "ReconciliationAlert" ADD COLUMN "generationTaskId" text,
  ADD CONSTRAINT "ReconciliationAlert_tenantId_generationTaskId_fkey"
  FOREIGN KEY ("tenantId", "generationTaskId") REFERENCES "GenerationTask" ("tenantId", id)
  ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ReconciliationAlert_tenantId_generationTaskId_idx"
  ON "ReconciliationAlert" ("tenantId", "generationTaskId");

UPDATE "ReconciliationAlert" a SET "generationTaskId" = t.id
FROM "TransactionalOutbox" o JOIN "GenerationTask" t ON (t."tenantId", t.id) = (o."tenantId", o."aggregateId")
WHERE a."tenantId" = o."tenantId" AND o."aggregateType" = 'GenerationTask' AND o."eventType" = 'QUEUED'
  AND a."nodeRunId" IS NULL AND a.reason = 'DEAD_LETTER_VERIFY_UPSTREAM ' || o.id;
COMMIT;
