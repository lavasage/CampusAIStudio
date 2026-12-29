BEGIN;

-- Prisma 6 cannot express a partial unique index or append-only tables.
CREATE UNIQUE INDEX IF NOT EXISTS "NodeRun_one_active_step"
  ON "NodeRun" ("workflowRunId", "stepIndex") WHERE "isActiveAttempt";

CREATE OR REPLACE FUNCTION reject_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
END;
$$;

CREATE OR REPLACE TRIGGER audit_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_history_mutation();
CREATE OR REPLACE TRIGGER wallet_ledger_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "WalletLedgerEntry"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_history_mutation();
CREATE OR REPLACE TRIGGER reversal_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON "LedgerReversal"
  FOR EACH STATEMENT EXECUTE FUNCTION reject_history_mutation();

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = '"SpaceHandover"'::regclass AND conname = 'ten_minute_handover') THEN
    ALTER TABLE "SpaceHandover" ADD CONSTRAINT ten_minute_handover
      CHECK ("handoverReadUntil" = "transferredAt" + INTERVAL '10 minutes' AND "previousOwnerId" <> "newOwnerId");
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = '"SubmissionReview"'::regclass AND conname = 'valid_review') THEN
    ALTER TABLE "SubmissionReview" ADD CONSTRAINT valid_review CHECK (score BETWEEN 0 AND 100 AND btrim(comment) <> '');
  END IF;
END;
$$;

COMMIT;
