import { z } from 'zod';
import { RoleSchema } from '../rbac.js';
import { MODEL_CATALOG } from '../pricing.js';

const name = z.string().trim().min(1).max(128);
const id = z.string().trim().min(1).max(160);
const modelId = id.refine((v) => MODEL_CATALOG.some((m) => m.id === v));
const positive = z.number().int().positive();
export const AccountInputSchema = z
  .object({
    account: name,
    displayName: name,
    role: RoleSchema.extract(['TEACHER', 'TA', 'STUDENT']),
    password: z
      .string()
      .min(12)
      .max(1024)
      .refine((s) => s.trim().length >= 12),
  })
  .strict();
export const AccountSummarySchema = AccountInputSchema.omit({ password: true }).extend({
  id,
  status: z.enum(['ACTIVE', 'DISABLED']),
  provisioned: z.boolean(),
  verified: z.boolean().optional(),
});
export const AssignmentLimitsSchema = z
  .object({
    perRun: positive.max(3200).optional(),
    perDay: positive.max(100000).optional(),
    concurrent: positive.max(2).optional(),
    maxSeconds: positive.max(3600).optional(),
    resolutions: z
      .array(z.string().regex(/^\d{3,5}(?:p|x\d{3,5})$/))
      .min(1)
      .max(30)
      .optional(),
  })
  .strict();
export const SchoolPolicySchema = z
  .object({
    version: id,
    warningPercent: positive.max(97),
    criticalPercent: positive.max(97),
    stopPercent: positive.max(98),
    models: z
      .array(
        z
          .object({
            modelId,
            enabled: z.boolean(),
            unitPoints: positive.max(600000).optional(),
            resolutions: AssignmentLimitsSchema.shape.resolutions,
            maxSeconds: AssignmentLimitsSchema.shape.maxSeconds,
          })
          .strict(),
      )
      .max(100),
    stages: z
      .array(
        z
          .object({ name: name.max(60), allowedModelIds: z.array(modelId).min(1).max(100) })
          .strict(),
      )
      .max(50),
  })
  .strict()
  .refine(
    (p) =>
      p.warningPercent < p.criticalPercent &&
      p.criticalPercent < p.stopPercent &&
      new Set(p.models.map((m) => m.modelId)).size === p.models.length &&
      new Set(p.stages.map((s) => s.name)).size === p.stages.length &&
      !p.models.some((m) => m.modelId === 'none' && m.unitPoints !== undefined),
  );
// Available to an authorized member only. This response field is never a policy write.
export const GatewayRoutesSchema = z.array(
  z
    .object({
      modelId,
      reference: z.boolean(),
      maxQuantity: positive.max(100),
      resolutions: z.string().min(1).max(32).array(),
      durations: positive.array(),
    })
    .strict(),
);
export const SpacePolicyResponseSchema = SchoolPolicySchema.innerType().extend({
  gatewayRoutes: GatewayRoutesSchema.optional(),
});
export type SchoolPolicy = z.infer<typeof SchoolPolicySchema>;
export const DefaultSchoolPolicy: SchoolPolicy = {
  version: 'baseline',
  warningPercent: 70,
  criticalPercent: 90,
  stopPercent: 98,
  models: [],
  stages: [],
};
export const GroupMemberSchema = z.object({
  userId: id,
  groupName: z.string().trim().min(1).max(80).nullable(),
});
export const AssignmentDetailSchema = z.object({
  groupWork: z.boolean().optional(),
  manualSubmission: z.boolean().optional(),
  requirements: z.string().trim().max(4000).optional(),
  dueAt: z.string().datetime().nullable().optional(),
  stage: z.string().trim().min(1).max(60).optional(),
  limits: AssignmentLimitsSchema.optional(),
});
