import { MODEL_CATALOG, type AiSubmitRequest } from '@campus-ai/shared';
import { z } from 'zod';
import { validInlineImage } from './reference-image.js';
import { GatewayError } from './controls.js';
import { modality } from './tasks.js';

export const capabilities = [
  'text-to-image',
  'image-to-image',
  'text-to-video',
  'image-to-video',
] as const;
export type Capability = (typeof capabilities)[number];
const resolution = z.string().trim().min(1).max(32);
const duration = z.number().int().positive().safe();
const endpoint = z.string().regex(/^[a-zA-Z0-9._-]{1,160}$/);
const binding = z
  .object({
    endpoint,
    resolutions: z.array(resolution).nonempty().optional(),
    durations: z.array(duration).nonempty().optional(),
    maxQuantity: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export function configuredModels(env: NodeJS.ProcessEnv) {
  const models = new Map<string, z.infer<typeof binding>>();
  if (env.CAS_ARK_MODELS === undefined && env.NODE_ENV !== 'production') return models;
  try {
    const data: unknown = JSON.parse(env.CAS_ARK_MODELS ?? '');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    for (const [key, value] of Object.entries(data)) {
      const [id, ability, ...extra] = key.split(':');
      const model = MODEL_CATALOG.find((m) => m.id === id);
      const capability = z.enum(capabilities).parse(ability);
      const route = binding.parse(typeof value === 'string' ? { endpoint: value } : value);
      if (
        extra.length ||
        model?.provider !== 'volcengine-ark' ||
        !capability.endsWith('-to-' + modality(model.category)) ||
        (model.category === 'vid' && (route.maxQuantity ?? 1) > 1) ||
        (model.category !== 'vid' && route.durations)
      )
        throw new Error();
      models.set(key, route);
    }
    if (!models.size) throw new Error();
  } catch {
    throw new Error('Invalid or missing CAS_ARK_MODELS');
  }
  return models;
}

const options = z
  .object({
    model: z.string().optional(),
    capability: z.enum(capabilities).optional(),
    image: z
      .string()
      .refine((value) => {
        if (value.startsWith('data:')) return validInlineImage(value);
        const url = URL.parse(value);
        return url?.protocol === 'https:' && !url.username && !url.password;
      })
      .optional(),
    size: resolution.optional(),
    resolution: resolution.optional(),
    duration: duration.optional(),
  })
  .strict();

type Request = Pick<AiSubmitRequest, 'category' | 'modelId' | 'params' | 'quantity' | 'faultMode'>;

// Direct adapter fixtures can target a synthetic endpoint. Configured services use only explicit bindings.
export function resolveArkRequest(
  request: Request,
  models?: ReturnType<typeof configuredModels>,
  referenceSelected = false,
) {
  const kind = modality(request.category);
  const parsed = options.safeParse(request.params ?? {});
  const entry = MODEL_CATALOG.find((m) => m.id === request.modelId);
  const quantity = request.quantity ?? 1;
  const reject = () => new GatewayError('UPSTREAM_REJECTED');
  if (
    !parsed.success ||
    (entry && (entry.provider !== 'volcengine-ark' || modality(entry.category) !== kind)) ||
    (request.faultMode && request.faultMode !== 'none') ||
    !Number.isInteger(quantity) ||
    quantity < 1 ||
    quantity > (kind === 'image' ? 100 : 1)
  )
    throw reject();
  const { capability, image, size, resolution, duration } = parsed.data;
  const ability = (image || referenceSelected ? 'image' : 'text') + '-to-' + kind;
  if (
    (capability && capability !== ability) ||
    ((image || capability || referenceSelected) && kind !== 'image' && kind !== 'video') ||
    (kind !== 'image' && size !== undefined) ||
    (kind !== 'video' && (resolution !== undefined || duration !== undefined))
  )
    throw reject();
  const route = models?.get(request.modelId + ':' + ability);
  if (models) {
    const spec = size ?? resolution;
    if (
      !route ||
      quantity > (route.maxQuantity ?? 1) ||
      (spec !== undefined && !route.resolutions?.includes(spec)) ||
      (duration !== undefined && !route.durations?.includes(duration))
    )
      throw reject();
  }
  return {
    model: route?.endpoint ?? request.modelId,
    image,
    params: { size, resolution, duration },
  };
}

export interface GatewayStep {
  modelId: string;
  quantity: number;
  resolution?: string;
  durationSeconds?: number;
  image?: string;
  referenceAssetId?: string;
  capability?: Capability;
}

export function gatewayParams(
  category: AiSubmitRequest['category'],
  step: Omit<GatewayStep, 'modelId' | 'quantity'>,
) {
  const params: Record<string, unknown> = {};
  if (step.resolution !== undefined)
    params[category === 'img' || category === 'image' ? 'size' : 'resolution'] = step.resolution;
  if (step.durationSeconds !== undefined) params.duration = step.durationSeconds;
  if (step.image !== undefined) params.image = step.image;
  if (step.capability !== undefined) params.capability = step.capability;
  return Object.keys(params).length ? params : undefined;
}
