-- Older close-outs marked the entire roster EXITED. A voluntary exit always
-- produces an exit request and, on completion, a member-specific ledger entry.
UPDATE "SpaceMember" AS m SET status = 'ARCHIVED'
FROM "Space" AS s
WHERE (s."tenantId", s.id) = (m."tenantId", m."spaceId")
  AND s.status = 'ARCHIVED' AND m.status = 'EXITED'
  AND EXISTS (
    SELECT 1 FROM "WalletLedgerEntry" AS e
    WHERE (e."tenantId", e."spaceId") = (m."tenantId", m."spaceId")
      AND e."eventType" = 'SPACE_ARCHIVED'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "WalletLedgerEntry" AS e
    WHERE (e."tenantId", e."spaceId", e."targetStudent") = (m."tenantId", m."spaceId", m."userId")
      AND e."eventType" = 'MEMBER_EXIT'
  )
  AND NOT EXISTS (
    SELECT 1 FROM "AuditLog" AS a
    WHERE (a."tenantId", a."resourceId", a."actorId") = (m."tenantId", m."spaceId", m."userId")
      AND a.action = 'EXIT_REQUESTED'
  );
