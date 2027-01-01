import { MODEL_CATALOG, type StorageAdapter } from '@campus-ai/shared';
import { checkedDownload } from '../../adapters/storage/download.js';
import {
  imageType,
  matchesImage,
  referenceLimit,
} from '../../adapters/ai-gateway/reference-image.js';
import type { Tx } from '../ledger/locks.js';

type Scope = { tenantId: string; spaceId: string; assignmentId: string; studentId: string };
type Source = {
  objectKey: string;
  contentType: string;
  byteLength: bigint;
  sha256: string;
  modelId: string;
};

// A gallery share never authorizes external processing. Require a successful
// original owned by this student in exactly the same assignment.
export async function referenceImage(tx: Tx, scope: Scope, id: string) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) return null;
  const { tenantId, spaceId, assignmentId, studentId } = scope;
  const [asset] = await tx.$queryRaw<
    Source[]
  >`SELECT a."objectKey",a."contentType",a."byteLength",a.sha256,n."modelId"
    FROM "AssetObject" a
    JOIN "NodeRun" n ON (n."tenantId",n.id)=(a."tenantId",a."nodeRunId")
    JOIN "WorkflowRun" r ON (r."tenantId",r.id)=(n."tenantId",n."workflowRunId")
    JOIN "SpaceMember" m ON (m."tenantId",m."spaceId",m."userId")=(r."tenantId",r."spaceId",r."studentId")
    JOIN "User" u ON (u."tenantId",u.id)=(m."tenantId",m."userId")
    JOIN "Space" s ON (s."tenantId",s.id)=(r."tenantId",r."spaceId")
    WHERE a."tenantId"=${tenantId} AND a.id=${id} AND r."spaceId"=${spaceId}
      AND r."assignmentId"=${assignmentId} AND r."studentId"=${studentId}
      AND u.status='ACTIVE' AND u.role='STUDENT' AND m.status='ACTIVE' AND s.status='ACTIVE'
      AND n."isActiveAttempt" AND n."accountingFinalized" AND n.status='SUCCEEDED' AND NOT n."conflictDetected"
      AND n."settlementSubstatus"='NORMAL' AND r."settlementSubstatus"='NORMAL'
      AND r."accountingFinalized" AND r.status IN ('SUCCEEDED','PARTIAL_SUCCEEDED')
      AND (r."billingUnit"='PER_STEP' OR (r.status='SUCCEEDED' AND NOT EXISTS (
        SELECT 1 FROM "NodeRun" later WHERE later."tenantId"=r."tenantId"
        AND later."workflowRunId"=r.id AND later."isActiveAttempt" AND later."stepIndex">n."stepIndex"
      )))`;
  if (
    !asset ||
    !asset.objectKey.startsWith(tenantId + '/') ||
    !/^[a-f0-9]{64}$/i.test(asset.sha256) ||
    !MODEL_CATALOG.some((m) => m.id === asset.modelId && m.category === 'img') ||
    asset.byteLength <= 0n ||
    asset.byteLength > BigInt(referenceLimit())
  )
    return null;
  const type = imageType(asset.contentType);
  if (!type) return null;
  return { type, key: asset.objectKey, length: Number(asset.byteLength), hash: asset.sha256 };
}

export async function readImage(
  storage: StorageAdapter,
  source: NonNullable<Awaited<ReturnType<typeof referenceImage>>>,
) {
  const stream = await checkedDownload(
    storage,
    source.key,
    source.length,
    source.hash,
    AbortSignal.timeout(15000),
    () => {},
  );
  const chunks: Buffer[] = [];
  for await (const part of stream) chunks.push(part);
  const bytes = Buffer.concat(chunks, source.length);
  if (!matchesImage(source.type, bytes)) return null;
  return 'data:' + source.type + ';base64,' + bytes.toString('base64');
}
