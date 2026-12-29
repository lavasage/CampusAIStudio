import { z } from 'zod';
import { SpaceTypeSchema } from '../rbac.js';

// PostgreSQL bigint values retain their precision on the JSON wire.
const points = z.string().regex(/^\d+$/);
const member = z.object({
  userId: z.string(),
  displayName: z.string(),
  status: z.string(),
  studentNumber: z.string().optional(),
  availablePoints: points.optional(),
  adminFrozenPoints: points.optional(),
  taskFrozenPoints: points.optional(),
  settledPoints: points.optional(),
  personalLimitPoints: points.optional(),
});
export const SpaceViewSchema = z.object({
  dailyRunLimit: z.number().int().positive().optional(),
  id: z.string(),
  name: z.string(),
  type: SpaceTypeSchema,
  budgetPoints: points.optional(),
  status: z.enum(['ACTIVE', 'ARCHIVED']).optional(),
  unallocatedPoints: points.optional(),
  frozenPoints: points.optional(),
  settledPoints: points.optional(),
  members: z.array(member).optional(),
  myAvailablePoints: points.optional(),
  myAdminFrozenPoints: points.optional(),
  myTaskFrozenPoints: points.optional(),
  mySettledPoints: points.optional(),
  myLimitPoints: points.optional(),
  poolAvailablePoints: points.optional(),
});
export const RunViewSchema = z.object({
  id: z.string(),
  spaceId: z.string(),
  status: z.string(),
  settledPoints: z.number().int(),
});
const positivePoints = z.number().int().positive().max(2_147_483_647);
export const GrantSchema = z
  .object({ points: positivePoints, reason: z.string().trim().min(1).max(2000) })
  .strict();
export const SupplementSchema = z
  .object({ points: positivePoints, evidence: z.string().trim().min(1).max(2000) })
  .strict();
export const ReviewSchema = z
  .object({
    score: z.number().int().min(0).max(100),
    comment: z.string().trim().min(1).max(4000),
    recommended: z.boolean(),
  })
  .strict();
// Existing clients can still submit a first grade. Changing one requires its revision.
export const GradeSubmissionSchema = ReviewSchema.extend({
  expectedVersion: z.number().int().min(0).max(2147483646).optional(),
});
export const IdResultSchema = z.object({ id: z.string() });
