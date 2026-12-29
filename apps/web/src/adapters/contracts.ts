import {
  AssignmentViewSchema,
  BudgetControlSchema,
  COPY,
  CreateSpaceSchema,
  PublishAssignmentSchema,
  ReasonSchema,
  RoleSchema,
  SpaceListSchema,
  TeacherOptionsSchema,
} from '@campus-ai/shared';

// Derive Zod primitives from shared schemas so the web workspace stays within
// its declared dependencies without modifying shared contract files.
const baseString = SpaceListSchema.element.shape.name;
const baseBoolean = BudgetControlSchema.shape.paused;

const requirementsText = baseString.trim().max(4000);
const dueAtWrite = baseString.datetime().nullable();
const dueAtRead = baseString.datetime({ offset: true }).nullable();

export const ExtendedPublishAssignmentSchema = PublishAssignmentSchema.extend({
  requirements: requirementsText.optional(),
  dueAt: dueAtWrite.optional(),
});

export const ExtendedAssignmentViewSchema = AssignmentViewSchema.extend({
  requirements: requirementsText.nullable().optional(),
  dueAt: dueAtRead.optional(),
}).passthrough();

export const UpdateAssignmentSchema = PublishAssignmentSchema.pick({ title: true }).extend({
  requirements: requirementsText,
  dueAt: dueAtWrite,
  isOpen: baseBoolean,
});

export const RenameSpaceSchema = CreateSpaceSchema.pick({ name: true });

export const ManagedAccountRoleSchema = RoleSchema.extract(['TEACHER', 'TA', 'STUDENT'] as const);

export const AccountItemSchema = TeacherOptionsSchema.element
  .extend({
    role: RoleSchema,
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

export type ExtendedAssignment = ReturnType<typeof ExtendedAssignmentViewSchema.parse>;
export type UpdateAssignmentInput = ReturnType<typeof UpdateAssignmentSchema.parse>;
export type AccountItem = ReturnType<typeof AccountItemSchema.parse>;
export type ManagedAccountRole = ReturnType<typeof ManagedAccountRoleSchema.parse>;

export function toDatetimeLocalValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    'T' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes())
  );
}

export function fromDatetimeLocalValue(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) throw new Error('INVALID_DUE_AT');
  return date.toISOString();
}

export function formatDueAt(iso: string | null | undefined): string {
  if (!iso) return COPY.campus.deadlineMissing;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return COPY.campus.deadlineMissing;
  return date.toLocaleString('zh-CN', {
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
