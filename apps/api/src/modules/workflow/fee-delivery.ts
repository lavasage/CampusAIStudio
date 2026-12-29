import type { AssetObject, NodeRun, PrismaClient } from '@prisma/client';
import type { StorageAdapter, StorageObjectVerification } from '@campus-ai/shared';
import { conflict } from '../ledger/locks.js';
import { matchesSource, type TransferUnit } from './execution.js';

export type FeeDelivery = {
  nodeId: string;
  logicalAttempt: number;
  evidenceVersion: number;
  objects: StorageObjectVerification[];
};

function sources(node: NodeRun) {
  if (node.transferPlan) return node.transferPlan as unknown as TransferUnit[];
  // Single-output transfers predating the manifest pinned their source on the node itself.
  return node.plannedObjectKey
    ? [
        {
          key: node.plannedObjectKey,
          byteLength: node.sourceByteLength,
          sha256: node.sourceSha256,
        },
      ]
    : [];
}

export async function readFeeDelivery(
  db: PrismaClient,
  storage: StorageAdapter,
  tenantId: string,
  runId: string,
  nodeId: string,
): Promise<FeeDelivery | null> {
  const node = await db.nodeRun.findFirst({
    where: {
      id: nodeId,
      tenantId,
      workflowRunId: runId,
      isActiveAttempt: true,
      conflictDetected: false,
      settlementSubstatus: 'FEE_RECONCILIATION_REQUIRED',
    },
  });
  if (!node) return null;
  const objects: StorageObjectVerification[] = [];
  try {
    for (const source of sources(node)) objects.push(await storage.verifyObject(source.key));
  } catch {
    return null;
  }
  return {
    nodeId,
    logicalAttempt: node.logicalAttempt,
    evidenceVersion: node.evidenceVersion,
    objects,
  };
}

// Rebind the live reads to the locked attempt, its pinned sources and all registered objects.
export function requireFeeDelivery(
  node: NodeRun,
  expected: number,
  assets: Pick<AssetObject, 'objectKey' | 'sha256' | 'byteLength'>[],
  proof: FeeDelivery | null,
) {
  const pinned = sources(node);
  if (
    !proof ||
    proof.nodeId !== node.id ||
    proof.logicalAttempt !== node.logicalAttempt ||
    proof.evidenceVersion !== node.evidenceVersion ||
    expected < 1 ||
    pinned.length !== expected ||
    assets.length !== expected ||
    proof.objects.length !== expected
  )
    conflict('FEE_DELIVERY_UNVERIFIED');

  const registered = new Map(assets.map((asset) => [asset.objectKey, asset]));
  for (const [i, source] of pinned.entries()) {
    const object = proof.objects[i]!;
    const asset = registered.get(source.key);
    if (
      !asset ||
      !matchesSource(object, source) ||
      asset.sha256 !== object.sha256 ||
      asset.byteLength !== BigInt(object.byteLength)
    )
      conflict('FEE_DELIVERY_UNVERIFIED');
    registered.delete(source.key);
  }
}
