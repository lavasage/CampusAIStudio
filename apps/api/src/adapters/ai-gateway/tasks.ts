import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  MODEL_CATALOG,
  assertSafeIntegerPoints,
  sumPoints,
  type AiPollResult,
  type AiSubmitReceipt,
  type AiSubmitRequest,
  type AiDeliveredUnit,
} from '@campus-ai/shared';

export function modality(category: AiSubmitRequest['category']) {
  switch (category) {
    case 'img':
    case 'image':
      return 'image';
    case 'vid':
    case 'video':
      return 'video';
    case 'text':
    case 'embedding':
      return category;
    case 'aud':
    default:
      throw new Error('Unsupported AI model category');
  }
}

export function unitPrice(request: AiSubmitRequest, mockFallback?: number): number {
  const model = MODEL_CATALOG.find((item) => item.id === request.modelId);
  if (model && modality(model.category) !== modality(request.category)) {
    throw new Error('Model category does not match its catalog entry');
  }
  const points = request.unitPricePoints ?? model?.points ?? mockFallback;
  if (points === undefined)
    throw new Error('A server-side integer unit price snapshot is required');
  return assertSafeIntegerPoints(points, 'unitPricePoints');
}

function submissionKey(request: AiSubmitRequest) {
  return JSON.stringify([request.tenantId, request.spaceId, request.idempotencyKey]);
}

export function localTaskId(provider: string, request: AiSubmitRequest) {
  return `${provider}-${createHash('sha256').update(submissionKey(request)).digest('hex')}`;
}

/** Coalesce concurrent submissions before starting upstream I/O. */
export class Submissions {
  private readonly entries = new Map<
    string,
    { request: AiSubmitRequest; receipt: Promise<AiSubmitReceipt> }
  >();

  async submit(
    request: AiSubmitRequest,
    send: (snapshot: AiSubmitRequest) => Promise<AiSubmitReceipt>,
  ) {
    if (
      ![
        request.tenantId,
        request.spaceId,
        request.taskId,
        request.idempotencyKey,
        request.modelId,
        request.prompt,
      ].every((s) => s?.trim())
    ) {
      throw new Error('Incomplete AI submission');
    }
    const key = submissionKey(request);
    // Retain only a digest of any reference image in the idempotency registry.
    const comparable = structuredClone(request);
    if (typeof comparable.params?.image === 'string')
      comparable.params.image = createHash('sha256').update(comparable.params.image).digest('hex');
    const entry = this.entries.get(key);
    if (entry) {
      if (!isDeepStrictEqual(entry.request, comparable))
        throw new Error('Conflicting idempotency key');
      return structuredClone(await entry.receipt);
    }
    const snapshot = structuredClone(request);
    const receipt = Promise.resolve()
      .then(() => send(snapshot))
      .catch((error: unknown) => {
        this.entries.delete(key);
        throw error;
      });
    this.entries.set(key, { request: comparable, receipt });
    return structuredClone(await receipt);
  }
}

export type UnitOutput =
  { artifactUrl: string } | { text: string } | { embedding: number[] } | { errorCode: string };

export function completedTask(
  id: string,
  price: number,
  outputs: UnitOutput[],
): AiPollResult & { status: 'SUCCEEDED' | 'FAILED' } {
  const deliveredUnits: AiDeliveredUnit[] = [];
  const failedUnits: NonNullable<AiPollResult['failedUnits']> = [];
  outputs.forEach((output, index) => {
    const unitId = `${id}:${index + 1}`;
    if ('errorCode' in output) failedUnits.push({ unitId, errorCode: output.errorCode });
    else deliveredUnits.push({ ...output, unitId, actualPoints: price });
  });
  return {
    upstreamTaskId: id,
    receiptId: `${id}:final`,
    status: failedUnits.length ? 'FAILED' : 'SUCCEEDED',
    ...(failedUnits.length && {
      errorCode: deliveredUnits.length ? 'PARTIAL_FAILURE' : failedUnits[0]!.errorCode,
    }),
    actualPoints: sumPoints(deliveredUnits.map((unit) => unit.actualPoints)),
    deliveredUnits,
    failedUnits,
    artifactUrls: deliveredUnits.flatMap((unit) => (unit.artifactUrl ? [unit.artifactUrl] : [])),
  };
}

export function unknownTask(
  upstreamTaskId: string,
  errorCode = 'UPSTREAM_UNKNOWN',
): AiPollResult & { status: 'UNKNOWN' } {
  return { upstreamTaskId, status: 'UNKNOWN', errorCode };
}
