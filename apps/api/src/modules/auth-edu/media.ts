import { Prisma } from '@prisma/client';
import { MODEL_CATALOG, type ModelCategory } from '@campus-ai/shared';

const beijingOffset = 8 * 60 * 60 * 1000;

// Simulate three calendar months from delivery. Neither access nor deletion depends on this date.
export function retentionDates(createdAt: Date) {
  const local = new Date(createdAt.getTime() + beijingOffset);
  const day = local.getUTCDate();
  local.setUTCMonth(local.getUTCMonth() + 3, 1);
  const monthEnd = new Date(local);
  monthEnd.setUTCMonth(local.getUTCMonth() + 1, 0);
  local.setUTCDate(Math.min(day, monthEnd.getUTCDate()));
  return {
    createdAt: createdAt.toISOString(),
    retainUntil: new Date(local.getTime() - beijingOffset).toISOString(),
  };
}

function models(category: ModelCategory) {
  return Prisma.join(
    MODEL_CATALOG.filter((m) => m.category === category && m.id !== 'none').map((m) => m.id),
  );
}

// All three routes use a=asset, n=node, r=run. Keep formats aligned with inline previews.
export const generatedMedia = Prisma.sql`(
  a."aigcMarked" AND a."byteLength" > 0 AND starts_with(a."objectKey", a."tenantId" || '/')
  AND (
    (n."modelId" IN (${models('img')}) AND a."contentType" IN ('image/png','image/jpeg','image/webp','image/gif','image/avif'))
    OR (n."modelId" IN (${models('vid')}) AND a."contentType" IN ('video/mp4','video/webm'))
    OR (n."modelId" IN (${models('aud')}) AND a."contentType" IN ('audio/mpeg','audio/wav','audio/ogg'))
  )
  AND r."accountingFinalized" AND n."isActiveAttempt" AND n.status='SUCCEEDED' AND n."accountingFinalized"
  AND (
    (r."billingUnit"='PER_STEP' AND r.status IN ('SUCCEEDED','PARTIAL_SUCCEEDED'))
    OR (r."billingUnit"='WHOLE_ORDER' AND r.status='SUCCEEDED' AND NOT EXISTS (
      SELECT 1 FROM "NodeRun" later WHERE later."tenantId"=r."tenantId"
      AND later."workflowRunId"=r.id AND later."isActiveAttempt" AND later."stepIndex">n."stepIndex"
    ))
  )
)`;

// Resolve the viewer's current membership against the original share, even after the author exits.
export function sharedMediaFor(userId: string) {
  return Prisma.sql`(s.status='ACTIVE' AND ${generatedMedia} AND EXISTS (
    SELECT 1 FROM "SpaceMember" m WHERE (m."tenantId",m."spaceId")=(s."tenantId",s.id)
    AND m."userId"=${userId} AND m.status='ACTIVE' AND (
      (s.type='PROJECT' AND a."sharedScope"='PROJECT')
      OR (a."sharedScope"='GROUP' AND a."sharedGroupId"=m."groupId")
    )
  ))`;
}
