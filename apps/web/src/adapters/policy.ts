import { COPY, MODEL_CATALOG, formatCopy, sumPoints, type ModelSpec } from '@campus-ai/shared';
import {
  DEFAULT_SPACE_POLICY,
  SpacePolicyWriteSchema,
  parseResolutionList,
  type ExtendedAssignment,
  type ExtendedWorkflowStep,
  type PolicyModel,
  type PolicyStage,
  type SpacePolicy,
  type SpacePolicyWrite,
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
  return stage ? stage.allowedModelIds : [];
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

export function gatewayRoute(policy: SpacePolicy, modelId: string, reference: boolean) {
  return policy.gatewayRoutes?.find(
    (route) => route.modelId === modelId && route.reference === reference,
  );
}
export function effectiveModelSpecs(
  modelId: string,
  assignment: ExtendedAssignment | undefined,
  policy: SpacePolicy = DEFAULT_SPACE_POLICY,
  reference = false,
): EffectiveModelSpecs {
  const entry = policyModelOf(modelId, policy);
  const route = gatewayRoute(policy, modelId, reference);
  const policyRes = (entry?.resolutions ?? []).filter(
    (v) => !!v && (!policy.gatewayRoutes || route?.resolutions.includes(v)),
  );
  const asgnRes = (assignment?.limits?.resolutions ?? []).filter(Boolean);
  const policyConfiguredResolutions =
    policyRes.length > 0 || !!(policy.gatewayRoutes && asgnRes.length);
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
  const policyConfiguredMaxSeconds =
    policyMax !== null && (!policy.gatewayRoutes || !!route?.durations.length);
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
  reference = false,
): { resolution?: string; durationSeconds?: number } {
  if (policy.gatewayRoutes && !gatewayRoute(policy, modelId, reference))
    throw Error('GATEWAY_UNAVAILABLE');
  const specs = effectiveModelSpecs(modelId, assignment, policy, reference);
  if (
    policy.gatewayRoutes &&
    ((selected.resolution && !specs.policyConfiguredResolutions) ||
      (selected.durationSeconds && !specs.policyConfiguredMaxSeconds))
  )
    throw Error('SPEC_NOT_ALLOWED');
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
    if (policy.gatewayRoutes) {
      const route = gatewayRoute(policy, step.modelId, step.referenceAssetId !== undefined);
      if (!route || route.maxQuantity < step.quantity) throw Error('GATEWAY_UNAVAILABLE');
      if (
        (step.resolution && !route.resolutions.includes(step.resolution)) ||
        (step.durationSeconds && !route.durations.includes(step.durationSeconds)) ||
        (assignment.limits?.resolutions?.length && !step.resolution) ||
        (spec?.category === 'vid' && assignment.limits?.maxSeconds && !step.durationSeconds)
      )
        throw Error('SPEC_NOT_ALLOWED');
    }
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

export function canManuallySubmitRun(input: {
  role: string;
  userId: string;
  spaceStatus: 'ACTIVE' | 'ARCHIVED';
  assignment: ExtendedAssignment | undefined;
  run: { id: string; assignmentId: string; studentId: string; status: string };
  submissions: readonly { assignmentId: string; studentId: string; workflowRunId: string | null }[];
}): boolean {
  if (input.role !== 'STUDENT') return false;
  if (input.spaceStatus !== 'ACTIVE') return false;
  if (!input.assignment || !input.assignment.isOpen || !input.assignment.manualSubmission) {
    return false;
  }
  if (input.run.studentId !== input.userId) return false;
  if (input.run.status !== 'SUCCEEDED' && input.run.status !== 'PARTIAL_SUCCEEDED') return false;
  return !input.submissions.some(
    (sub) => sub.assignmentId === input.run.assignmentId && sub.studentId === input.userId,
  );
}

export function formatPolicyStagesText(stages: readonly PolicyStage[]): string {
  return stages.map((st) => st.name + ': ' + st.allowedModelIds.join(', ')).join('\n');
}

export function parsePolicyStagesText(raw: string): PolicyStage[] {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const stages: PolicyStage[] = [];
  for (const line of lines) {
    const sep = line.search(/[:\uff1a]/);
    if (sep <= 0) throw new Error('INVALID_POLICY_STAGES');
    const name = line.slice(0, sep).trim();
    const rest = line.slice(sep + 1).trim();
    const allowedModelIds = rest
      ? Array.from(
          new Set(
            rest
              .split(/[,;\uff0c\uff1b\s]+/)
              .map((s) => s.trim())
              .filter(Boolean),
          ),
        )
      : [];
    if (!name) throw new Error('INVALID_POLICY_STAGES');
    stages.push({ name, allowedModelIds });
  }
  return stages;
}

export interface PolicyModelFormRow {
  modelId: string;
  enabled: boolean;
  unitPoints: string;
  resolutions: string;
  maxSeconds: string;
}

export function nextVersion(previous: SpacePolicy['version']) {
  const n = Number(previous);
  return Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER ? n + 1 : 1;
}
export function buildNextSemesterPolicy(
  current: SpacePolicy,
  draft: {
    warningPercent: number;
    criticalPercent: number;
    stopPercent: number;
    models: readonly PolicyModelFormRow[];
    stagesText: string;
  },
): SpacePolicyWrite {
  const existingMap = new Map(current.models.map((m) => [m.modelId, m]));
  const editedIds = new Set<string>();
  const models: SpacePolicyWrite['models'] = [];

  for (const row of draft.models) {
    editedIds.add(row.modelId);
    const hadExisting = existingMap.has(row.modelId);
    const pointsTrim = row.unitPoints.trim();
    const unitPoints = pointsTrim === '' ? undefined : Number(pointsTrim);
    const resList = parseResolutionList(row.resolutions);
    const secTrim = row.maxSeconds.trim();
    const maxSeconds = secTrim === '' ? undefined : Number(secTrim);
    const customized =
      !row.enabled || unitPoints !== undefined || resList.length > 0 || maxSeconds !== undefined;
    if (customized || hadExisting) {
      models.push({
        modelId: row.modelId,
        enabled: row.enabled,
        ...(unitPoints !== undefined && { unitPoints }),
        ...(resList.length > 0 && { resolutions: resList }),
        ...(maxSeconds !== undefined && { maxSeconds }),
      });
    }
  }

  // Preserve any server-defined models that are not part of the static catalog list.
  for (const existing of current.models) {
    if (editedIds.has(existing.modelId)) continue;
    models.push({
      modelId: existing.modelId,
      enabled: existing.enabled,
      ...(typeof existing.unitPoints === 'number' && { unitPoints: existing.unitPoints }),
      ...(existing.resolutions &&
        existing.resolutions.length > 0 && {
          resolutions: existing.resolutions,
        }),
      ...(typeof existing.maxSeconds === 'number' && { maxSeconds: existing.maxSeconds }),
    });
  }

  const stages = parsePolicyStagesText(draft.stagesText);
  return SpacePolicyWriteSchema.parse({
    version: nextVersion(current.version),
    warningPercent: draft.warningPercent,
    criticalPercent: draft.criticalPercent,
    stopPercent: draft.stopPercent,
    models,
    stages,
  });
}
