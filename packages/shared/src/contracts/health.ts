import { z } from 'zod';
import { RoleSchema } from '../rbac.js';

export const HealthResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  timestamp: z.string().datetime(),
  pointsPerRmb: z.number().int().positive(),
  storageProvider: z.enum(['local', 's3']),
  aiGatewayProvider: z.enum(['mock', 'volcengine-ark']),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const PlatformMetaResponseSchema = z.object({
  name: z.string(),
  pointsPerRmb: z.number().int().positive(),
  defaultSemesterPoolPoints: z.number().int().nonnegative(),
  circuitBreakerPercent: z.number().int().min(1).max(100),
  maxConcurrentTasksPerStudent: z.number().int().positive(),
  roles: z.array(RoleSchema),
});

export type PlatformMetaResponse = z.infer<typeof PlatformMetaResponseSchema>;
