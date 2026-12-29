import { z } from 'zod';

export const StudioBoardSchema = z
  .object({
    draft: z.string().max(8000),
    shots: z.array(z.string().max(500)).max(12),
    styleRef: z.string().max(500),
    lockStyle: z.boolean(),
    camera: z.string().max(160),
    ratio: z.string().max(24),
    narration: z.string().max(2000),
    soundtrack: z.string().max(160),
    outputMode: z.enum(['all', 'img', 'vid']).optional(),
    referenceAssetId: z.string().max(160).optional(),
    imgModel: z.string().max(160).optional(),
    vidModel: z.string().max(160).optional(),
    audModel: z.string().max(160).optional(),
    imgResolution: z.string().max(32).optional(),
    vidResolution: z.string().max(32).optional(),
    vidDuration: z.string().max(16).optional(),
  })
  .strict();

export const StudioRevisionSchema = z.object({
  version: z.number().int().positive(),
  content: StudioBoardSchema,
  updatedAt: z.string().datetime(),
});
export const TeachingSnapshotsSchema = z.array(
  z.object({
    source: z.enum(['TEACHING', 'SUBMISSION']),
    author: z.string(),
    assignment: z.string(),
    content: StudioBoardSchema,
    at: z.string().datetime(),
  }),
);
