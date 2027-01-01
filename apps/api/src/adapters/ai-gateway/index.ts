import {
  MODEL_CATALOG,
  type AiProviderAdapter,
  type AiGatewayProviderKind,
} from '@campus-ai/shared';
import { VolcengineArkAdapter, validateArkConfig } from './ark.js';
import { MockAiProviderAdapter, type MockCallback } from './mock.js';
import {
  configuredModels,
  gatewayParams,
  resolveArkRequest,
  type GatewayStep,
} from './capabilities.js';

export { MockAiProviderAdapter, VolcengineArkAdapter };
export { GatewayError } from './controls.js';
export { capabilities, type Capability, type GatewayStep } from './capabilities.js';

export function resolveAiGatewayProvider(env: NodeJS.ProcessEnv): AiGatewayProviderKind {
  const provider = providerKind(env);
  if (provider === 'volcengine-ark' && !configuredModels(env).size)
    throw new Error('Missing CAS_ARK_MODELS');
  return provider;
}

// Standalone non-production query clients may recover existing IDs without enabling any new work.
function providerKind(env: NodeJS.ProcessEnv): AiGatewayProviderKind {
  const name = env.AI_GATEWAY_PROVIDER;
  if (name === 'volcengine-ark') {
    validateArkConfig(env);
    return name;
  }
  if (name !== undefined && name !== 'mock') throw new Error('Unsupported AI_GATEWAY_PROVIDER');
  if (
    env.NODE_ENV === 'production' ||
    env.VOLC_ARK_API_KEY?.trim() ||
    env.CAS_ARK_MODELS !== undefined ||
    env.CAS_ARK_ARTIFACT_HOSTS !== undefined ||
    (name === undefined && env.VOLC_ARK_BASE_URL)
  )
    throw new Error('Explicit real AI_GATEWAY_PROVIDER is required');
  return 'mock';
}

export function gatewayRoutes(env: NodeJS.ProcessEnv) {
  if (resolveAiGatewayProvider(env) === 'mock') return undefined;
  return Array.from(configuredModels(env), ([key, binding]) => {
    const [id, ability] = key.split(':');
    return {
      modelId: id!,
      reference: ability!.startsWith('image-'),
      maxQuantity: binding.maxQuantity ?? 1,
      resolutions: binding.resolutions ?? [],
      durations: binding.durations ?? [],
    };
  });
}

export function supportsGatewayStep(env: NodeJS.ProcessEnv, step: GatewayStep): boolean {
  const entry = MODEL_CATALOG.find((m) => m.id === step.modelId);
  const reference = step.referenceAssetId !== undefined;
  if (
    reference &&
    (step.image !== undefined || (entry?.category !== 'img' && entry?.category !== 'vid'))
  )
    return false;
  if (resolveAiGatewayProvider(env) === 'mock') return true;
  if (entry?.provider !== 'volcengine-ark') return false;
  const models = configuredModels(env);
  try {
    resolveArkRequest(
      {
        modelId: step.modelId,
        category: entry.category,
        quantity: step.quantity,
        params: gatewayParams(entry.category, step),
      },
      models,
      reference,
    );
    return true;
  } catch {
    return false;
  }
}

export function createAiProviderAdapter(
  env: NodeJS.ProcessEnv,
  options: { onCallback?: MockCallback } = {},
): AiProviderAdapter {
  switch (providerKind(env)) {
    case 'mock':
      return new MockAiProviderAdapter(env, options.onCallback);
    case 'volcengine-ark':
      return new VolcengineArkAdapter(env);
  }
}
