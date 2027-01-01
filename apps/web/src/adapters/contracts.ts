import {
  AssignmentViewSchema,
  BudgetControlSchema,
  COPY,
  CreateSpaceSchema,
  HealthResponseSchema,
  GatewayRoutesSchema,
  IdentifierSchema,
  IdResultSchema,
  MemberChangeSchema,
  PublishAssignmentSchema,
  ReasonSchema,
  RoleSchema,
  SEMESTER_BUDGET_DEFAULTS,
  SpaceListSchema,
  SubmitRunSchema,
  SupplementViewSchema,
  TeacherOptionsSchema,
  WorkflowStepSchema,
} from '@campus-ai/shared';

// Derive Zod primitives from shared schemas so the web workspace stays within
// its declared dependencies without modifying shared contract files.
const baseString = SpaceListSchema.element.shape.name;
const baseBoolean = BudgetControlSchema.shape.paused;
const nonNegativeInt = MemberChangeSchema.shape.points;

const requirementsText = baseString.trim().max(4000);
const dueAtWrite = baseString.datetime().nullable();
const dueAtRead = baseString.datetime({ offset: true }).nullable();
const stageNameText = baseString.trim().min(1).max(80);
const resolutionToken = baseString.trim().min(1).max(32);

export const AssignmentLimitsSchema = CreateSpaceSchema.omit({
  semesterId: true,
  type: true,
  name: true,
})
  .extend({
    perRun: nonNegativeInt.min(1).max(100).optional(),
    perDay: nonNegativeInt.min(1).max(10_000).optional(),
    concurrent: nonNegativeInt.min(1).max(2).optional(),
    maxSeconds: nonNegativeInt.min(1).max(600).optional(),
    resolutions: resolutionToken.array().min(1).max(20).optional(),
  })
  .strict();

export const AssignmentLimitsReadSchema = CreateSpaceSchema.omit({
  semesterId: true,
  type: true,
  name: true,
})
  .extend({
    perRun: nonNegativeInt.min(1).nullable().optional(),
    perDay: nonNegativeInt.min(1).nullable().optional(),
    concurrent: nonNegativeInt.min(1).max(2).nullable().optional(),
    maxSeconds: nonNegativeInt.min(1).nullable().optional(),
    resolutions: resolutionToken.array().nullable().optional(),
  })
  .passthrough();

export const ExtendedPublishAssignmentSchema = PublishAssignmentSchema.extend({
  requirements: requirementsText.optional(),
  dueAt: dueAtWrite.optional(),
  stage: stageNameText.optional(),
  limits: AssignmentLimitsSchema.optional(),
  manualSubmission: baseBoolean.optional(),
  groupWork: baseBoolean.optional(),
});

export const ExtendedAssignmentViewSchema = AssignmentViewSchema.extend({
  requirements: requirementsText.nullable().optional(),
  dueAt: dueAtRead.optional(),
  stage: baseString.trim().nullable().optional(),
  limits: AssignmentLimitsReadSchema.nullable().optional(),
  manualSubmission: baseBoolean.optional(),
  groupWork: baseBoolean.optional(),
}).passthrough();

export const UpdateAssignmentSchema = PublishAssignmentSchema.pick({ title: true }).extend({
  requirements: requirementsText,
  dueAt: dueAtWrite,
  isOpen: baseBoolean,
  stage: stageNameText.nullable().optional(),
  limits: AssignmentLimitsSchema.nullable().optional(),
});

export const RenameSpaceSchema = CreateSpaceSchema.pick({ name: true });

export const CreateSemesterSchema = CreateSpaceSchema.omit({
  semesterId: true,
  type: true,
  name: true,
})
  .extend({
    termCode: baseString.trim().min(1).max(64),
    regularPoints: nonNegativeInt,
    reservePoints: nonNegativeInt,
  })
  .strict()
  .refine((v) => v.regularPoints + v.reservePoints > 0, {
    message: 'INVALID_SEMESTER_BUDGET',
  });

export const SpaceGroupItemSchema = IdResultSchema.omit({ id: true })
  .extend({
    userId: IdentifierSchema,
    groupName: baseString.trim().min(1).max(64).nullable(),
  })
  .passthrough();

export const SpaceGroupListSchema = SpaceGroupItemSchema.array();

export const SetSpaceGroupSchema = IdResultSchema.omit({ id: true })
  .extend({
    userId: IdentifierSchema,
    groupName: baseString.trim().min(1).max(64).nullable(),
  })
  .strict();

export const SpaceAssistantItemSchema = TeacherOptionsSchema.element.passthrough();
export const SpaceAssistantListSchema = SpaceAssistantItemSchema.array();

export const AddAssistantSchema = IdResultSchema.omit({ id: true })
  .extend({
    account: baseString.trim().min(1).max(128),
  })
  .strict();

export const ExtendedSupplementViewSchema = SupplementViewSchema.extend({
  decisionReason: baseString.trim().nullable().optional(),
  rejectionReason: baseString.trim().nullable().optional(),
}).passthrough();

export const PolicyModelWriteSchema = IdResultSchema.omit({ id: true })
  .extend({
    modelId: IdentifierSchema,
    enabled: baseBoolean,
    unitPoints: nonNegativeInt.optional(),
    resolutions: resolutionToken.array().min(1).max(20).optional(),
    maxSeconds: nonNegativeInt.min(1).max(600).optional(),
  })
  .strict();

export const PolicyStageWriteSchema = IdResultSchema.omit({ id: true })
  .extend({
    name: baseString.trim().min(1).max(80),
    allowedModelIds: IdentifierSchema.array(),
  })
  .strict();

export const SpacePolicyWriteSchema = IdResultSchema.omit({ id: true })
  .extend({
    version: nonNegativeInt.min(1),
    warningPercent: nonNegativeInt.min(1).max(100),
    criticalPercent: nonNegativeInt.min(1).max(100),
    stopPercent: nonNegativeInt.min(1).max(98),
    models: PolicyModelWriteSchema.array(),
    stages: PolicyStageWriteSchema.array(),
  })
  .strict()
  .refine((p) => p.warningPercent < p.criticalPercent && p.criticalPercent < p.stopPercent, {
    message: 'INVALID_POLICY_THRESHOLDS',
  });

export const MutationAckSchema = IdResultSchema.partial().passthrough();

export const PolicyModelSchema = IdResultSchema.omit({ id: true })
  .extend({
    modelId: IdentifierSchema,
    enabled: baseBoolean,
    unitPoints: nonNegativeInt.nullable().optional(),
    resolutions: resolutionToken.array().nullable().optional(),
    maxSeconds: nonNegativeInt.min(1).nullable().optional(),
  })
  .passthrough();

export const PolicyStageSchema = IdResultSchema.omit({ id: true })
  .extend({
    name: baseString.trim().min(1).max(80),
    allowedModelIds: IdentifierSchema.array(),
  })
  .passthrough();

export const SpacePolicySchema = IdResultSchema.omit({ id: true })
  .extend({
    version: nonNegativeInt.or(IdentifierSchema),
    warningPercent: nonNegativeInt.min(1).max(100),
    criticalPercent: nonNegativeInt.min(1).max(100),
    stopPercent: nonNegativeInt.min(1).max(98),
    models: PolicyModelSchema.array(),
    stages: PolicyStageSchema.array(),
    gatewayRoutes: GatewayRoutesSchema.optional(),
  })
  .passthrough();

export const SemesterPolicyResponseSchema = IdResultSchema.omit({ id: true }).extend({
  policy: SpacePolicySchema,
  level: IdentifierSchema,
});
export const ExtendedWorkflowStepSchema = WorkflowStepSchema.extend({
  resolution: resolutionToken.optional(),
  durationSeconds: nonNegativeInt.min(1).max(600).optional(),
});

export const ExtendedSubmitRunSchema = SubmitRunSchema.extend({
  steps: ExtendedWorkflowStepSchema.array().min(1).max(32),
});

export const HealthStatusSchema = HealthResponseSchema.extend({
  storageProvider: baseString.trim().min(1),
  aiGatewayProvider: baseString.trim().min(1),
}).passthrough();

export const ManagedAccountRoleSchema = RoleSchema.extract(['TEACHER', 'TA'] as const);

export const AccountItemSchema = TeacherOptionsSchema.element
  .extend({
    role: RoleSchema,
    verified: BudgetControlSchema.shape.paused.optional(),
    status: baseString.trim().min(1),
  })
  .passthrough();

export const AccountListSchema = AccountItemSchema.array();

export const CreateAccountSchema = TeacherOptionsSchema.element
  .omit({ id: true })
  .extend({
    account: baseString.trim().min(1).max(128),
    displayName: baseString.trim().min(1).max(128),
    role: ManagedAccountRoleSchema,
    password: baseString.min(12).max(1024),
  })
  .strict();

export const UpdateAccountStatusSchema = ReasonSchema.extend({
  disabled: baseBoolean,
}).strict();

export type AssignmentLimits = ReturnType<typeof AssignmentLimitsSchema.parse>;
export type ExtendedAssignment = ReturnType<typeof ExtendedAssignmentViewSchema.parse>;
export type UpdateAssignmentInput = ReturnType<typeof UpdateAssignmentSchema.parse>;
export type CreateSemesterInput = ReturnType<typeof CreateSemesterSchema.parse>;
export type SpaceGroupItem = ReturnType<typeof SpaceGroupItemSchema.parse>;
export type SpaceAssistantItem = ReturnType<typeof SpaceAssistantItemSchema.parse>;
export type ExtendedSupplement = ReturnType<typeof ExtendedSupplementViewSchema.parse>;
export type PolicyModel = ReturnType<typeof PolicyModelSchema.parse>;
export type PolicyStage = ReturnType<typeof PolicyStageSchema.parse>;
export type SpacePolicy = ReturnType<typeof SpacePolicySchema.parse>;
export type SpacePolicyWrite = ReturnType<typeof SpacePolicyWriteSchema.parse>;
export type ExtendedWorkflowStep = ReturnType<typeof ExtendedWorkflowStepSchema.parse>;
export type HealthStatus = ReturnType<typeof HealthStatusSchema.parse>;
export type AccountItem = ReturnType<typeof AccountItemSchema.parse>;
export type ManagedAccountRole = ReturnType<typeof ManagedAccountRoleSchema.parse>;

export const DEFAULT_SPACE_POLICY: Readonly<SpacePolicy> = Object.freeze({
  version: 0,
  warningPercent: SEMESTER_BUDGET_DEFAULTS.yellowAlertPercent,
  criticalPercent: SEMESTER_BUDGET_DEFAULTS.orangeAlertPercent,
  stopPercent: SEMESTER_BUDGET_DEFAULTS.circuitBreakerPercent,
  models: [],
  stages: [],
});

export function parseResolutionList(raw: string): string[] {
  const parts = raw
    .split(/[,;\uff0c\uff1b\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return Array.from(new Set(parts));
}

export function buildLimitsObject(input: {
  perRun: string;
  perDay: string;
  concurrent: string;
  maxSeconds: string;
  resolutions: string;
}): AssignmentLimits | undefined {
  const parseOptionalInt = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const num = Number(trimmed);
    return Number.isInteger(num) ? num : NaN;
  };
  const perRun = parseOptionalInt(input.perRun);
  const perDay = parseOptionalInt(input.perDay);
  const concurrent = parseOptionalInt(input.concurrent);
  const maxSeconds = parseOptionalInt(input.maxSeconds);
  const resolutions = parseResolutionList(input.resolutions);
  const candidate = {
    ...(perRun !== undefined && { perRun }),
    ...(perDay !== undefined && { perDay }),
    ...(concurrent !== undefined && { concurrent }),
    ...(maxSeconds !== undefined && { maxSeconds }),
    ...(resolutions.length > 0 && { resolutions }),
  };
  if (Object.keys(candidate).length === 0) return undefined;
  return AssignmentLimitsSchema.parse(candidate);
}

// Campus dates use Beijing time (UTC+08) even when the device is outside China.
export const CAMPUS_TIME_ZONE = 'Asia/Shanghai';

export function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '';
  return new Date(timestamp + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);
}

export function fromDatetimeLocalValue(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::[0-5]\d(?:\.\d{1,3})?)?$/.test(trimmed))
    throw new Error('INVALID_DUE_AT');
  const date = new Date(trimmed + '+08:00');
  if (
    !Number.isFinite(date.getTime()) ||
    toDatetimeLocalValue(date.toISOString()) !== trimmed.slice(0, 16)
  )
    throw new Error('INVALID_DUE_AT');
  return date.toISOString();
}

export function formatDueAt(iso: string | null | undefined): string {
  if (!iso) return COPY.campus.deadlineMissing;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return COPY.campus.deadlineMissing;
  return date.toLocaleString('zh-CN', {
    timeZone: CAMPUS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function isPastDue(iso: string | null | undefined, nowMs = Date.now()): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  return !Number.isNaN(ts) && ts < nowMs;
}
