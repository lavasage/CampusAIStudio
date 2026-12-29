BEGIN;

-- Append replayable admission receipts and settlement attribution without rewriting historical entries.
ALTER TABLE "WalletLedgerEntry"
  ADD COLUMN "availableAfterPoints" BIGINT,
  ADD COLUMN "nodeRunId" TEXT,
  ADD COLUMN "semesterId" TEXT,
  ADD CONSTRAINT "WalletLedgerEntry_tenantId_nodeRunId_fkey"
    FOREIGN KEY ("tenantId","nodeRunId") REFERENCES "NodeRun" ("tenantId",id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "WalletLedgerEntry_tenantId_semesterId_fkey"
    FOREIGN KEY ("tenantId","semesterId") REFERENCES "SemesterBudget" ("tenantId",id) ON DELETE RESTRICT ON UPDATE CASCADE;

-- Pre-wallet course spaces can already have outstanding task holds and historical spend.
INSERT INTO "SpaceBalance" ("tenantId","spaceId","unallocatedPoints")
SELECT s."tenantId",s.id,s."budgetPoints"-s."frozenPoints"-s."settledPoints"-
  COALESCE((SELECT sum(COALESCE(w."availablePoints",0)+m."adminFrozenPoints")
    FROM "SpaceMember" m LEFT JOIN "MemberWallet" w USING ("tenantId","spaceId","userId")
    WHERE (m."tenantId",m."spaceId")=(s."tenantId",s.id)),0)
FROM "Space" s WHERE s.type='COURSE' ON CONFLICT ("tenantId","spaceId") DO NOTHING;

COMMIT;
