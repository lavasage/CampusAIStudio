import { z } from 'zod';
import {
  IdentifierSchema as id,
  ReasonSchema,
  SemesterViewSchema,
  SubmissionViewSchema,
} from './ledger.js';
import { BillingUnitSchema } from '../rbac.js';

export const RunStatusSchema = z.enum([
  'QUEUED',
  'RUNNING',
  'TRANSFERRING',
  'SUCCEEDED',
  'PARTIAL_SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'UNKNOWN_TIMEOUT',
]);
export const DeliverableSchema = z.object({
  id,
  createdAt: z.string().datetime().optional(),
  retainUntil: z.string().datetime().optional(),
  contentType: z.string(),
  byteLength: z.string().regex(/^\d+$/),
});
export const CampusRunSchema = z.object({
  id,
  assignmentId: id,
  studentId: id,
  hasSubmission: z.boolean().optional(),
  status: RunStatusSchema,
  billingUnit: BillingUnitSchema,
  frozenPoints: z.number().int(),
  settledPoints: z.number().int(),
  prompt: z.string(),
  enqueuedAt: z.string().datetime(),
  nodes: z.array(
    z.object({
      id,
      stepIndex: z.number().int(),
      modelId: id,
      status: z.string(),
      assets: DeliverableSchema.array(),
    }),
  ),
});
export type CampusRun = z.infer<typeof CampusRunSchema>;
export const DeliverySnapshotSchema = z
  .object({
    runs: CampusRunSchema.array(),
    submissions: SubmissionViewSchema.array(),
  })
  .refine(({ runs, submissions }) => {
    const submitted = new Set(submissions.map((s) => s.workflowRunId).filter(Boolean));
    return runs.every((run) => submitted.delete(run.id) === run.hasSubmission) && !submitted.size;
  });
export type Deliverable = z.infer<typeof DeliverableSchema>;
export const TeachingRosterSchema = z.array(
  z.object({ userId: id, displayName: z.string(), status: z.string() }),
);
export const TeacherOptionsSchema = z.array(
  z.object({ id, displayName: z.string(), account: z.string() }),
);

const incident = z.object({ id, status: RunStatusSchema, settlementSubstatus: z.string() });
const ticket = z.object({ id, targetTaskId: id, status: z.enum(['OPEN', 'CLOSED']) });
export const OpenTicketSchema = ReasonSchema.extend({ targetTaskId: id });
export const TicketDetailSchema = ticket.extend({
  run: incident,
  nodes: z.array(
    z.object({
      id,
      status: z.string(),
      logicalAttempt: z.number().int(),
      evidenceVersion: z.number().int(),
      settlementSubstatus: z.string(),
    }),
  ),
});
export const OpsOverviewSchema = z.object({
  semesters: SemesterViewSchema.array(),
  incidentCount: z.number().int().nonnegative(),
  dlqCount: z.number().int().nonnegative(),
  incidents: incident.array(),
  tickets: ticket.array(),
  deadLetters: z.array(
    z.object({ id, aggregateId: id, eventType: z.string(), attempts: z.number().int() }),
  ),
  fees: z.array(z.object({ id, workflowRunId: id, frozenPoints: z.number().int() })),
});
export const PatrolStatusSchema = z.object({
  id,
  status: z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'BUSY', 'FAILED']),
  checked: z.number().int().nonnegative(),
});
export type TicketDetail = z.infer<typeof TicketDetailSchema>;
export type OpsOverview = z.infer<typeof OpsOverviewSchema>;
export type PatrolStatus = z.infer<typeof PatrolStatusSchema>;
