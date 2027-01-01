import { z } from 'zod';
import { StudioBoardSchema } from './studio-board.js';
import { AssignmentDetailSchema } from './school.js';
import { BillingUnitSchema, SpaceTypeSchema } from '../rbac.js';
import { GrantSchema, SupplementSchema, ReviewSchema } from './education.js';

export { StudioBoardSchema };
export { StudioRevisionSchema, TeachingSnapshotsSchema } from './studio-board.js';
export const IdentifierSchema = z.string().trim().min(1).max(160);
export const IdempotencyHeadersSchema = z
  .object({
    'idempotency-key': z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/\S/)
      .describe('Stable identifier for one operation, reused on retries'),
  })
  .passthrough();
export const ReasonSchema = GrantSchema.pick({ reason: true });
export const FeeApprovalSchema = ReasonSchema.extend({
  approver: z.string().trim().min(1).max(160),
});
export const AllocationSchema = GrantSchema;
export const ReserveAllocationSchema = SupplementSchema.extend({
  requestId: IdentifierSchema.optional(),
});
export const HandoverSchema = z.object({ newOwnerId: IdentifierSchema }).strict();
export const BudgetControlSchema = ReasonSchema.extend({ paused: z.boolean() });
export const CreateSpaceSchema = z
  .object({
    semesterId: IdentifierSchema,
    type: SpaceTypeSchema,
    name: z.string().trim().min(1).max(200),
  })
  .strict();

export const SpaceListSchema = z.array(
  z.object({
    id: IdentifierSchema,
    semesterId: IdentifierSchema,
    ownerUserId: IdentifierSchema.nullable().optional(),
    ownerName: z.string().nullable().optional(),
    canManage: z.boolean().optional(),
    type: SpaceTypeSchema,
    name: z.string(),
    status: z.enum(['ACTIVE', 'ARCHIVED']),
  }),
);

export const RosterRowSchema = z
  .object({
    studentNumber: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{2,24}$/),
    name: z.string().trim().min(1).max(25),
  })
  .strict();
export const RosterRowsSchema = z.array(RosterRowSchema).min(1).max(100);
const csv = z.string().min(1).max(32_000);
export const RosterImportSchema = z.union([
  csv,
  z.object({ csv }).strict(),
  z.object({ rows: RosterRowsSchema }).strict(),
]);
export const RosterResultSchema = z.object({ imported: z.number().int().min(1).max(100) });

export const MemberChangeSchema = GrantSchema.extend({
  action: z.enum(['GRANT', 'RECLAIM', 'SET_LIMIT', 'FREEZE', 'UNFREEZE']),
  points: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .describe('Absolute cap for SET_LIMIT; positive delta for other actions'),
});
export const InterventionSchema = MemberChangeSchema.extend({
  approver: z.string().trim().min(1).max(160),
}).describe(
  'One approved adjustment per Idempotency-Key within a tenant. Reusing the key with a different space, member, action, points, reason or approver returns 409.',
);
export const PublishAssignmentSchema = AssignmentDetailSchema.extend({
  title: z.string().trim().min(1).max(200),
  isClassroomMode: z.boolean(),
  allowedModelIds: z.array(IdentifierSchema).min(1).max(50),
  billingUnit: BillingUnitSchema,
}).strict();
export const WorkflowStepSchema = z
  .object({
    modelId: IdentifierSchema,
    referenceAssetId: IdentifierSchema.optional(),
    quantity: z.number().int().min(1).max(100),
    resolution: z
      .string()
      .regex(/^\d{3,5}(?:p|x\d{3,5})$/)
      .optional(),
    durationSeconds: z.number().int().positive().max(3600).optional(),
  })
  .strict();
export const SubmitRunSchema = z
  .object({
    spaceId: IdentifierSchema,
    assignmentId: IdentifierSchema,
    prompt: z.string().trim().min(1).max(16_000),
    steps: z.array(WorkflowStepSchema).min(1).max(32),
    board: StudioBoardSchema.optional(),
  })
  .strict();
export const RunAcceptedSchema = z.object({
  runId: IdentifierSchema,
  frozenPoints: z.number().int().nonnegative(),
  availablePoints: z
    .string()
    .regex(/^\d+$/)
    .describe(
      'Available points after admission. For historical tasks without a balance snapshot, the current spendable member balance is returned.',
    ),
});
export const AssignmentViewSchema = PublishAssignmentSchema.extend({
  id: IdentifierSchema,
  isOpen: z.boolean(),
});
export const SubmissionViewSchema = z.object({
  id: IdentifierSchema,
  assignmentId: IdentifierSchema,
  studentId: IdentifierSchema,
  workflowRunId: IdentifierSchema.nullable(),
  submittedAt: z.string().datetime(),
  reviewVersion: z.number().int().nonnegative().optional(),
  review: ReviewSchema.extend({ reviewerId: IdentifierSchema }).nullable(),
});
export const SemesterListSchema = z.array(z.object({ id: IdentifierSchema, termCode: z.string() }));
export const SupplementViewSchema = z.object({
  id: IdentifierSchema,
  registeredBy: IdentifierSchema,
  responsibleTeacherId: IdentifierSchema,
  requestedPoints: z.number().int(),
  evidence: z.string(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']),
  approvedBy: z.string().nullable(),
  rejectionReason: z.string().nullable().optional(),
});
export const ExitResultSchema = z.object({ status: z.enum(['PENDING_EXIT', 'EXITED']) });
export const ReversalSchema = GrantSchema.extend({
  operationKey: z.string().trim().min(1).max(128),
});
export const EntryIdSchema = z
  .string()
  .regex(/^[1-9]\d{0,18}$/)
  .refine((v) => BigInt(v) <= 9223372036854775807n);
export const LedgerQuerySchema = z
  .object({
    spaceId: IdentifierSchema.optional(),
    from: z.string().datetime().optional(),
    until: z.string().datetime().optional(),
    actorId: IdentifierSchema.optional(),
    eventType: IdentifierSchema.optional(),
    q: z.string().trim().min(1).max(200).optional(),
    studentNumber: IdentifierSchema.optional(),
    taskId: IdentifierSchema.optional(),
    sort: z
      .enum(['time_desc', 'amount_asc', 'amount_desc', 'consumed_asc', 'consumed_desc'])
      .optional(),
  })
  .strict();
export const LedgerRowSchema = z.object({
  id: z.string(),
  createdAt: z.string().datetime(),
  spaceId: z.string().nullable(),
  spaceName: z.string().nullable(),
  semesterId: z.string().nullable(),
  actorId: z.string(),
  actorAccount: z.string().nullable(),
  eventType: z.string(),
  deltaPoints: z.number().int(),
  signedPoints: z.number().int(),
  consumedPoints: z.number().int(),
  taskId: z.string().nullable(),
  studentNumber: z.string().nullable(),
  targetStudent: z.string().nullable(),
  reason: z.string(),
  approver: z.string().nullable(),
  traceId: z.string().nullable(),
  reversalOfEntryId: z.string().nullable(),
  operationKey: z.string().nullable(),
});
export const LedgerRowsSchema = z.array(LedgerRowSchema);
const balance = z.string().regex(/^\d+$/);
export const SemesterViewSchema = z.object({
  id: IdentifierSchema,
  termCode: z.string(),
  totalPoolPoints: balance,
  regularAvailPoints: balance,
  reserveAvailPoints: balance,
  allocatedPoints: balance,
  exposurePoints: balance,
  isPausedByAdmin: z.boolean(),
});
export type RosterImport = z.infer<typeof RosterImportSchema>;
export type MemberChange = z.infer<typeof MemberChangeSchema>;
export type SubmitRun = z.infer<typeof SubmitRunSchema>;
export const ProviderDecisionSchema = z
  .object({
    logicalAttempt: z.number().int().positive(),
    evidenceVersion: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(1000),
    outcome: z.enum(['CONFIRMED_SUCCESS', 'CONFIRMED_FAILURE', 'CONFIRMED_CANCEL']),
    upstreamTaskId: IdentifierSchema.optional(),
  })
  .strict();
export type ProviderDecision = z.infer<typeof ProviderDecisionSchema>;
export type RunAccepted = z.infer<typeof RunAcceptedSchema>;
export type LedgerQuery = z.infer<typeof LedgerQuerySchema>;
export type LedgerRow = z.infer<typeof LedgerRowSchema>;
