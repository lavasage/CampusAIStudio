import { z } from 'zod';
const count = z.number().int().nonnegative();
const decimal = z.string().regex(/^\d+$/);
const common = { total: count, failed: count, unknown: count, feeReview: count };
const tasksSchema = z
  .object({
    ...common,
    succeeded: count,
    partial: count,
    cancelled: count,
    inFlight: count,
    completed: count,
    averageMs: count.nullable(),
    p95Ms: count.nullable(),
  })
  .strict();
const modelSchema = z.object({ model: z.string(), ...common }).strict();
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;
const verificationSchema = z
  .object({
    day: z.string().regex(dayPattern),
    channel: z.enum(['SMS', 'EMAIL']),
    simulated: z.boolean(),
    requested: count,
    sent: count,
    failed: count,
    providerErrors: count,
    timeouts: count,
    throttled: count,
    pending: count,
    costMicros: decimal,
  })
  .strict();
export const OpsMetricsSchema = z
  .object({
    tasks: tasksSchema,
    models: z.array(modelSchema),
    alerts: z.object({ open: count, deadLetters: count }).strict(),
    storage: z.object({ count, bytes: decimal }).strict(),
    verification: z.array(verificationSchema),
  })
  .strict();

export type OpsMetrics = z.infer<typeof OpsMetricsSchema>;
export const SharedAssetsSchema = z.array(
  z
    .object({
      id: z.string(),
      createdAt: z.string().datetime().optional(),
      retainUntil: z.string().datetime().optional(),
      contentType: z.string(),
      byteLength: decimal,
      author: z.string(),
      scope: z.enum(['PROJECT', 'GROUP']),
      title: z.string(),
    })
    .strict(),
);
