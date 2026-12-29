import type { AiProviderAdapter } from '@campus-ai/shared';
import { VolcengineArkAdapter } from './ark.js';
import { MockAiProviderAdapter, type MockCallback } from './mock.js';

export { MockAiProviderAdapter, VolcengineArkAdapter };
export { GatewayError } from './controls.js';

export function createAiProviderAdapter(
  env: NodeJS.ProcessEnv,
  options: { onCallback?: MockCallback } = {},
): AiProviderAdapter {
  switch (env.AI_GATEWAY_PROVIDER ?? 'mock') {
    case 'mock':
      return new MockAiProviderAdapter(env, options.onCallback);
    case 'volcengine-ark':
      return new VolcengineArkAdapter(env);
    default:
      throw new Error('Unsupported AI_GATEWAY_PROVIDER');
  }
}
