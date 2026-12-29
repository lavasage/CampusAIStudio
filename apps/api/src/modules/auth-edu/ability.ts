import type { Role } from '@campus-ai/shared';

export type Action =
  | 'read'
  | 'register'
  | 'approve'
  | 'grade'
  | 'grant'
  | 'handover'
  | 'close'
  | 'create'
  | 'manage'
  | 'submit'
  | 'reconcile'
  | 'exit'
  | 'export';
export type Resource =
  | 'Space'
  | 'Roster'
  | 'Assignment'
  | 'WorkflowRun'
  | 'Submission'
  | 'Review'
  | 'Ledger'
  | 'OpsTicket'
  | 'Supplement'
  | 'Asset';
export type Rule = { action: Action; subject: Resource; fields?: string[] };
export type RolePolicy = { can(action: Action, subject: Resource, field?: string): boolean };
export type PolicyFactory = (role: Role) => RolePolicy;

const spaceFields = ['id', 'name', 'type', 'dailyRunLimit'];
const ownFields = [
  ...spaceFields,
  'myAvailablePoints',
  'mySettledPoints',
  'myAdminFrozenPoints',
  'myTaskFrozenPoints',
  'myLimitPoints',
  'poolAvailablePoints',
];
const runFields = ['id', 'spaceId', 'status', 'settledPoints'];
const read = (subject: Resource, fields: string[]): Rule => ({ action: 'read', subject, fields });
const management = read('Space', [
  ...spaceFields,
  'budgetPoints',
  'members',
  'status',
  'unallocatedPoints',
  'frozenPoints',
  'settledPoints',
  'poolAvailablePoints',
]);
const roster = read('Roster', ['userId', 'displayName', 'status']);
const managedRoster = read('Roster', [
  ...roster.fields!,
  'studentNumber',
  'availablePoints',
  'adminFrozenPoints',
  'taskFrozenPoints',
  'settledPoints',
  'personalLimitPoints',
]);
const assignment = read('Assignment', ['id', 'title', 'billingUnit']);
const submission = read('Submission', ['id', 'assignmentId', 'studentId']);
const review = read('Review', ['score', 'comment', 'recommended']);
const ledger = read('Ledger', ['id', 'deltaPoints', 'reason']);
const run = read('WorkflowRun', runFields);
const asset = read('Asset', ['content']);

export const rules: Record<Role, Rule[]> = {
  STUDENT: [
    read('Space', ownFields),
    assignment,
    submission,
    review,
    run,
    asset,
    ledger,
    { action: 'submit', subject: 'WorkflowRun' },
    { action: 'exit', subject: 'Space' },
  ],
  TA: [
    read('Space', spaceFields),
    roster,
    assignment,
    { action: 'register', subject: 'Supplement' },
    { action: 'read', subject: 'Supplement' },
  ],
  TEACHER: [
    management,
    managedRoster,
    assignment,
    submission,
    review,
    ledger,
    run,
    asset,
    { action: 'register', subject: 'Supplement' },
    { action: 'grant', subject: 'Ledger' },
    { action: 'grade', subject: 'Review' },
    { action: 'create', subject: 'Space' },
    { action: 'manage', subject: 'Roster' },
    { action: 'manage', subject: 'Assignment' },
    { action: 'read', subject: 'Supplement' },
  ],
  SCHOOL_ADMIN: [
    management,
    managedRoster,
    assignment,
    ledger,
    { action: 'approve', subject: 'Supplement' },
    { action: 'handover', subject: 'Space' },
    { action: 'manage', subject: 'Ledger' },
    { action: 'close', subject: 'Space' },
    { action: 'export', subject: 'Ledger' },
    { action: 'read', subject: 'Supplement' },
  ],
  PLATFORM_OPS: [
    ledger,
    run,
    read('OpsTicket', ['id', 'targetTaskId', 'status']),
    { action: 'close', subject: 'OpsTicket' },
    { action: 'reconcile', subject: 'OpsTicket' },
  ],
};

// The PoC consumes these same declarations. The deployed policy has no external dependency.
export const nativePolicy: PolicyFactory = (role) => ({
  can(action, subject, field) {
    return rules[role].some(
      (rule) =>
        rule.action === action &&
        rule.subject === subject &&
        (field === undefined || rule.fields?.includes(field)),
    );
  },
});
