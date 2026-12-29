import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MODEL_CATALOG } from '@campus-ai/shared';
import {
  capabilities,
  supportsGatewayStep,
  type Capability,
  VolcengineArkAdapter,
} from './index.js';

// No request on import or dry run. The point ceiling is not an estimate of the provider invoice.
export async function probeArk(
  env: NodeJS.ProcessEnv,
  modelId: string,
  capability: Capability,
  live = false,
) {
  if (env.AI_GATEWAY_PROVIDER !== 'volcengine-ark' || !capabilities.includes(capability))
    throw new Error('Ark capability required');
  const model = MODEL_CATALOG.find((m) => m.id === modelId);
  const image = capability.startsWith('image-') ? env.CAS_ARK_PROBE_SYNTHETIC_IMAGE : undefined;
  if (!model || !supportsGatewayStep(env, { modelId, quantity: 1, capability, image }))
    throw new Error('Capability disabled');
  const report = { modelId, capability, estimatedPlatformPoints: model.points };
  if (!live) return { ...report, status: 'DRY_RUN' };
  const ceiling = Number(env.CAS_ARK_PROBE_BUDGET_POINTS);
  if (
    env.CAS_ARK_PROBE !== 'AUTHORIZED_SINGLE_REQUEST' ||
    !Number.isSafeInteger(ceiling) ||
    ceiling < model.points
  )
    throw new Error('Live probe disabled');
  let submitted = false;
  let providerRequestId: string | undefined;
  const adapter = new VolcengineArkAdapter(env, async (url, init) => {
    if (init?.method === 'POST') {
      if (submitted) throw new Error('Probe submission limit');
      submitted = true;
    }
    const response = await fetch(url, init);
    if (init?.method === 'POST') {
      const id = response.headers.get('x-request-id');
      if (id && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)) providerRequestId = id;
    }
    return response;
  });
  const traceId = randomUUID();
  const { upstreamTaskId } = await adapter.submit({
    tenantId: 'probe',
    spaceId: 'probe',
    taskId: traceId,
    idempotencyKey: traceId,
    traceId,
    modelId,
    category: model.category,
    quantity: 1,
    unitPricePoints: model.points,
    prompt: 'A blue cube on a plain white background',
    params: { capability, image },
  });
  const submission = { ...report, traceId, providerRequestId, upstreamTaskId };
  for (let i = 0; i < 10; i++) {
    const result = await adapter.pollTask(upstreamTaskId, {
      unitPricePoints: model.points,
      category: model.category,
      traceId,
    });
    if (!['RUNNING', 'QUEUED'].includes(result.status))
      return {
        ...submission,
        status: result.status,
        units: result.deliveredUnits?.length ?? 0,
        platformPoints: result.actualPoints,
      };
    await delay(2000);
  }
  return { ...submission, status: 'PENDING' };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [modelId, capability, flag, ...rest] = process.argv.slice(2);
    if (!modelId || !capability || (flag && flag !== '--live') || rest.length)
      throw new Error('Invalid arguments');
    const result = await probeArk(
      process.env,
      modelId,
      capability as Capability,
      flag === '--live',
    );
    console.log(JSON.stringify(result));
    if (!['DRY_RUN', 'SUCCEEDED'].includes(result.status)) process.exitCode = 2;
  } catch {
    console.error('Ark 联调未完成，请核对能力映射、测试授权和额度。请先查单，避免重复提交。');
    process.exitCode = 1;
  }
}
