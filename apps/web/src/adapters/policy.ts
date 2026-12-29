import { COPY, MODEL_CATALOG, formatCopy, sumPoints, type ModelSpec } from '@campus-ai/shared';
import {
  DEFAULT_SPACE_POLICY,
  type ExtendedAssignment,
  type ExtendedWorkflowStep,
  type PolicyModel,
  type SpacePolicy,
} from './contracts.js';

export interface EffectiveModelSpecs {
  policyConfiguredResolutions: boolean;
  allowedResolutions: string[];
  resolutionConflict: boolean;
  policyConfiguredMaxSeconds: boolean;
  maxSeconds: number | null;
}

export function policyModelOf(
  modelId: string,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): PolicyModel | undefined {
  return policy.models.find((m) => m.modelId === modelId);
}

export function isModelEnabledByPolicy(
  modelId: string,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): boolean {
  const entry = policyModelOf(modelId, policy);
  return entry ? entry.enabled : true;
}

export function effectiveModelUnitPoints(
  modelId: string,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): number {
  const entry = policyModelOf(modelId, policy);
  if (
    entry &&
    typeof entry.unitPoints === 'number' &&
    Number.isSafeInteger(entry.unitPoints) &&
    entry.unitPoints >= 0
  ) {
    return entry.unitPoints;
  }
  return MODEL_CATALOG.find((m) => m.id === modelId)?.points ?? 0;
}

export function stageAllowedModelIds(
  stageName: string | null | undefined,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): string[] | null {
  const trimmed = stageName?.trim();
  if (!trimmed) return null;
  const stage = policy.stages.find((s) => s.name.trim() === trimmed);
  return stage ? stage.allowedModelIds : null;
}

export function isModelAllowedForAssignment(
  model: ModelSpec | string,
  assignment: ExtendedAssignment | undefined,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): boolean {
  if (!assignment) return false;
  const spec = typeof model === 'string' ? MODEL_CATALOG.find((m) => m.id === model) : model;
  if (!spec) return false;
  if (!isModelEnabledByPolicy(spec.id, policy)) return false;
  if (!assignment.allowedModelIds.includes(spec.id)) return false;
  if (assignment.isClassroomMode && !spec.classroomAllowed) return false;
  const stageAllowed = stageAllowedModelIds(assignment.stage, policy);
  if (stageAllowed !== null && !stageAllowed.includes(spec.id)) return false;
  return true;
}

export function effectiveModelSpecs(
  modelId: string,
  assignment: ExtendedAssignment | undefined,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): EffectiveModelSpecs {
  const entry = policyModelOf(modelId, policy);
  const policyRes = (entry?.resolutions ?? []).filter(Boolean);
  const asgnRes = (assignment?.limits?.resolutions ?? []).filter(Boolean);
  const policyConfiguredResolutions = policyRes.length > 0;
  let allowedResolutions: string[] = [];
  let resolutionConflict = false;
  if (policyConfiguredResolutions) {
    if (asgnRes.length > 0) {
      allowedResolutions = policyRes.filter((r) => asgnRes.includes(r));
      resolutionConflict = allowedResolutions.length === 0;
    } else {
      allowedResolutions = [...policyRes];
    }
  }

  const policyMax =
    typeof entry?.maxSeconds === 'number' && entry.maxSeconds > 0 ? entry.maxSeconds : null;
  const asgnMax =
    typeof assignment?.limits?.maxSeconds === 'number' && assignment.limits.maxSeconds > 0
      ? assignment.limits.maxSeconds
      : null;
  const policyConfiguredMaxSeconds = policyMax !== null;
  const maxSeconds =
    policyMax !== null ? (asgnMax !== null ? Math.min(policyMax, asgnMax) : policyMax) : null;

  return {
    policyConfiguredResolutions,
    allowedResolutions,
    resolutionConflict,
    policyConfiguredMaxSeconds,
    maxSeconds,
  };
}

export function buildStepSpecs(
  modelId: string,
  selected: { resolution?: string; durationSeconds?: string },
  assignment: ExtendedAssignment,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): { resolution?: string; durationSeconds?: number } {
  const specs = effectiveModelSpecs(modelId, assignment, policy);
  const out: { resolution?: string; durationSeconds?: number } = {};

  if (specs.policyConfiguredResolutions) {
    if (specs.resolutionConflict) throw new Error('SPEC_NOT_ALLOWED');
    const res = selected.resolution?.trim() ?? '';
    if (res) {
      if (!specs.allowedResolutions.includes(res)) throw new Error('SPEC_NOT_ALLOWED');
      out.resolution = res;
    }
  }

  if (specs.policyConfiguredMaxSeconds && specs.maxSeconds !== null) {
    const rawDuration = selected.durationSeconds?.trim() ?? '';
    if (rawDuration) {
      const parsed = Number(rawDuration);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > specs.maxSeconds) {
        throw new Error('SPEC_NOT_ALLOWED');
      }
      out.durationSeconds = parsed;
    }
  }

  return out;
}

export function formatAssignmentLimitBadges(assignment: ExtendedAssignment): string[] {
  const limits = assignment.limits;
  if (!limits) return [];
  const c = COPY.campus;
  const badges: string[] = [];
  if (typeof limits.perRun === 'number') {
    badges.push(formatCopy(c.limitPerRunTag, { value: limits.perRun }));
  }
  if (typeof limits.perDay === 'number') {
    badges.push(formatCopy(c.limitPerDayTag, { value: limits.perDay }));
  }
  if (typeof limits.concurrent === 'number') {
    badges.push(formatCopy(c.limitConcurrentTag, { value: limits.concurrent }));
  }
  if (typeof limits.maxSeconds === 'number') {
    badges.push(formatCopy(c.limitMaxSecondsTag, { value: limits.maxSeconds }));
  }
  if (limits.resolutions && limits.resolutions.length > 0) {
    badges.push(formatCopy(c.limitResolutionsTag, { value: limits.resolutions.join(' / ') }));
  }
  return badges;
}

export function computeStepQuote(
  steps: readonly ExtendedWorkflowStep[],
  assignment: ExtendedAssignment,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
): { steps: ExtendedWorkflowStep[]; points: number } {
  const perRun = assignment.limits?.perRun;
  const totalQuantity = steps.reduce((acc, s) => acc + s.quantity, 0);
  if (typeof perRun === 'number' && totalQuantity > perRun) {
    throw new Error('LIMIT_EXCEEDED');
  }
  const parts = steps.map((step) => {
    const spec = MODEL_CATALOG.find((m) => m.id === step.modelId);
    if (!spec) throw new Error('MODEL_NOT_ALLOWED');
    if (!isModelEnabledByPolicy(spec.id, policy)) throw new Error('MODEL_DISABLED');
    if (!assignment.allowedModelIds.includes(spec.id)) throw new Error('MODEL_NOT_ALLOWED');
    if (assignment.isClassroomMode && !spec.classroomAllowed) throw new Error('MODEL_NOT_ALLOWED');
    const stageAllowed = stageAllowedModelIds(assignment.stage, policy);
    if (stageAllowed !== null && !stageAllowed.includes(spec.id)) {
      throw new Error('STAGE_MODEL_NOT_ALLOWED');
    }
    return effectiveModelUnitPoints(spec.id, policy) * step.quantity;
  });
  return { steps: [...steps], points: sumPoints(parts) };
}
