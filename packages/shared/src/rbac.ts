import { z } from 'zod';
import { COPY } from './copy/index.js';

export const RoleSchema = z.enum(['SCHOOL_ADMIN', 'TEACHER', 'TA', 'STUDENT', 'PLATFORM_OPS']);

export type Role = z.infer<typeof RoleSchema>;

export const SpaceTypeSchema = z.enum(['COURSE', 'PROJECT']);
export type SpaceType = z.infer<typeof SpaceTypeSchema>;

export const BillingUnitSchema = z.enum(['PER_STEP', 'WHOLE_ORDER']);
export type BillingUnit = z.infer<typeof BillingUnitSchema>;

export const ROLE_LABELS = COPY.roles satisfies Record<Role, string>;
