import {
  BudgetControlSchema,
  IdResultSchema,
  IdentifierSchema,
  MemberChangeSchema,
  ReasonSchema,
  SpaceListSchema,
} from '@campus-ai/shared';

// Derive Zod primitives from @campus-ai/shared without direct zod imports.
const baseString = SpaceListSchema.element.shape.name;
const baseBoolean = BudgetControlSchema.shape.paused;
const nonNegativeInt = MemberChangeSchema.shape.points;
const emptyObject = IdResultSchema.omit({ id: true });

export const CLAIM_STATUSES = ['PENDING', 'CONFLICT', 'VERIFIED', 'REJECTED'] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

export const ROSTER_ADMISSION_STATUSES = [
  'UNREGISTERED',
  'UNBOUND',
  'PENDING',
  'CONFLICT',
  'JOINED',
  'EXITED',
  'DISABLED',
] as const;
export type RosterAdmissionStatus = (typeof ROSTER_ADMISSION_STATUSES)[number];

export const INVITE_MODES = ['ROSTER', 'REVIEW', 'OPEN', 'CLOSED', 'TARGET'] as const;
export type InviteMode = (typeof INVITE_MODES)[number];

export const COURSE_INVITE_MODES = ['ROSTER', 'REVIEW', 'OPEN', 'CLOSED'] as const;
export type CourseInviteMode = (typeof COURSE_INVITE_MODES)[number];

export const INVITE_STATUSES = [
  'OPEN',
  'REVOKED',
  'ACCEPTED',
  'REJECTED',
  'EXPIRED',
  'PENDING',
  'CLOSED',
] as const;
export type InviteStatus = (typeof INVITE_STATUSES)[number];

export const INVITE_SPACE_TYPES = ['COURSE', 'PROJECT'] as const;
export type InviteSpaceType = (typeof INVITE_SPACE_TYPES)[number];

export const QUOTA_RULES = ['PERSONAL', 'SHARED_LIMIT'] as const;
export type QuotaRule = (typeof QUOTA_RULES)[number];

export const RESPOND_STATUSES = ['ACCEPTED', 'REJECTED', 'PENDING'] as const;
export type RespondInvitationStatus = (typeof RESPOND_STATUSES)[number];

function enumString<const T extends readonly string[]>(values: T, errorCode: string) {
  return baseString.refine((v): v is T[number] => (values as readonly string[]).includes(v), {
    message: errorCode,
  });
}

function literalString<const T extends string>(expected: T) {
  return baseString.refine((v): v is T => v === expected, { message: 'INVALID_ACTION' });
}

export const IdentityClaimItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    studentNumber: baseString.trim().min(1),
    name: baseString.trim().min(1),
    status: enumString(CLAIM_STATUSES, 'INVALID_CLAIM_STATUS'),
    reason: baseString.nullable().optional(),
  })
  .passthrough();

export const IdentityClaimListSchema = IdentityClaimItemSchema.array();

export const DecideIdentityClaimSchema = ReasonSchema.extend({
  approve: baseBoolean,
}).strict();

export const RosterAdmissionItemSchema = emptyObject
  .extend({
    studentNumber: baseString.trim().min(1),
    name: baseString.trim().min(1),
    status: enumString(ROSTER_ADMISSION_STATUSES, 'INVALID_ROSTER_STATUS'),
  })
  .passthrough();

export const SpaceInvitationItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    code: baseString.nullable().optional(),
    mode: enumString(INVITE_MODES, 'INVALID_INVITE_MODE'),
    status: enumString(INVITE_STATUSES, 'INVALID_INVITE_STATUS'),
    expiresAt: baseString.nullable().optional(),
    memberLimit: nonNegativeInt.min(1).nullable().optional(),
    description: baseString.nullable().optional(),
    identity: baseString.nullable().optional(),
    targetName: baseString.nullable().optional(),
  })
  .passthrough();

export const SpaceJoinRequestItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    studentNumber: baseString.trim().min(1),
    name: baseString.trim().min(1),
    status: baseString.trim().min(1),
  })
  .passthrough();

export const SpaceCandidateItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    studentNumber: baseString.trim().min(1),
    name: baseString.trim().min(1),
  })
  .passthrough();

export const SpaceAdmissionViewSchema = emptyObject
  .extend({
    roster: RosterAdmissionItemSchema.array(),
    invitations: SpaceInvitationItemSchema.array(),
    requests: SpaceJoinRequestItemSchema.array(),
    candidates: SpaceCandidateItemSchema.array(),
  })
  .passthrough();

export const RestoreMemberSchema = ReasonSchema.extend({
  studentNumber: baseString.trim().min(2).max(24),
}).strict();

export const CreateInvitationSchema = emptyObject
  .extend({
    mode: enumString(INVITE_MODES, 'INVALID_INVITE_MODE'),
    expiresAt: baseString.datetime({ offset: true }),
    memberLimit: nonNegativeInt.min(1).max(10_000).optional(),
    targetId: IdentifierSchema.optional(),
    description: baseString.trim().min(1).max(500).optional(),
    identity: baseString.trim().min(1).max(80).optional(),
  })
  .strict()
  .refine((v) => v.mode !== 'TARGET' || Boolean(v.targetId), {
    message: 'TARGET_REQUIRED',
  });

export const InvitationCreatedSchema = IdResultSchema.extend({
  code: baseString.trim().min(1),
}).passthrough();

export const DecideJoinRequestSchema = emptyObject
  .extend({
    approve: baseBoolean,
  })
  .strict();

export const StudentInvitationItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    code: baseString.trim().min(1),
    name: baseString.trim().min(1),
    type: enumString(INVITE_SPACE_TYPES, 'INVALID_SPACE_TYPE'),
    ownerName: baseString.nullable().optional(),
    mode: enumString(INVITE_MODES, 'INVALID_INVITE_MODE'),
    status: enumString(INVITE_STATUSES, 'INVALID_INVITE_STATUS'),
    identity: baseString.nullable().optional(),
    description: baseString.nullable().optional(),
    expiresAt: baseString.nullable().optional(),
    quotaRule: enumString(QUOTA_RULES, 'INVALID_QUOTA_RULE'),
  })
  .passthrough();

export const StudentInvitationListSchema = StudentInvitationItemSchema.array();

export const PreviewInvitationSchema = emptyObject
  .extend({
    code: baseString.trim().min(1).max(128),
  })
  .strict();

export const RespondInvitationSchema = emptyObject
  .extend({
    code: baseString.trim().min(1).max(128),
    accept: baseBoolean,
  })
  .strict();

export const RespondInvitationResultSchema = emptyObject
  .extend({
    status: enumString(RESPOND_STATUSES, 'INVALID_RESPOND_STATUS'),
  })
  .passthrough();

export const TeamRulesSchema = emptyObject
  .extend({
    minSize: nonNegativeInt.min(1).max(10_000),
    maxSize: nonNegativeInt.min(1).max(10_000),
    maxGroups: nonNegativeInt.min(1).max(10_000),
    allowCreate: baseBoolean,
    allowJoin: baseBoolean,
    locked: baseBoolean,
    deadline: baseString.nullable(),
  })
  .passthrough();

export const TeamRulesWriteSchema = emptyObject
  .extend({
    minSize: nonNegativeInt.min(1).max(10_000),
    maxSize: nonNegativeInt.min(1).max(10_000),
    maxGroups: nonNegativeInt.min(1).max(10_000),
    allowCreate: baseBoolean,
    allowJoin: baseBoolean,
    locked: baseBoolean,
    deadline: baseString.datetime({ offset: true }).nullable(),
  })
  .strict()
  .refine((r) => r.minSize <= r.maxSize, { message: 'INVALID_TEAM_RULES' });

export const TeamItemSchema = emptyObject
  .extend({
    id: IdentifierSchema,
    name: baseString.trim().min(1),
    size: nonNegativeInt,
    points: baseString.or(nonNegativeInt).nullable().optional(),
    leaderId: IdentifierSchema.nullable().optional(),
  })
  .passthrough();

export const SpaceTeamsViewSchema = emptyObject
  .extend({
    rules: TeamRulesSchema,
    teams: TeamItemSchema.array(),
    myGroupId: IdentifierSchema.nullable(),
  })
  .passthrough();

export const TeamConfigureActionSchema = emptyObject
  .extend({
    action: literalString('CONFIGURE'),
    rules: TeamRulesWriteSchema,
  })
  .strict();

export const TeamAutoActionSchema = emptyObject
  .extend({
    action: literalString('AUTO'),
    size: nonNegativeInt.min(1).max(10_000),
  })
  .strict();

export const TeamCreateActionSchema = emptyObject
  .extend({
    action: literalString('CREATE'),
    name: baseString.trim().min(1).max(40),
  })
  .strict();

export const TeamJoinActionSchema = emptyObject
  .extend({
    action: literalString('JOIN'),
    groupId: IdentifierSchema,
  })
  .strict();

export const TeamLeaveActionSchema = emptyObject
  .extend({
    action: literalString('LEAVE'),
  })
  .strict();

export const TeamDissolveActionSchema = emptyObject
  .extend({
    action: literalString('DISSOLVE'),
    groupId: IdentifierSchema,
  })
  .strict();

export const TeamLeaderActionSchema = emptyObject
  .extend({
    action: literalString('LEADER'),
    userId: IdentifierSchema,
    groupId: IdentifierSchema,
  })
  .strict();

export type IdentityClaimItem = ReturnType<typeof IdentityClaimItemSchema.parse>;
export type SpaceAdmissionView = ReturnType<typeof SpaceAdmissionViewSchema.parse>;
export type SpaceInvitationItem = ReturnType<typeof SpaceInvitationItemSchema.parse>;
export type StudentInvitationItem = ReturnType<typeof StudentInvitationItemSchema.parse>;
export type RespondInvitationResult = ReturnType<typeof RespondInvitationResultSchema.parse>;
export type TeamRules = ReturnType<typeof TeamRulesSchema.parse>;
export type TeamRulesWrite = ReturnType<typeof TeamRulesWriteSchema.parse>;
export type TeamItem = ReturnType<typeof TeamItemSchema.parse>;
export type SpaceTeamsView = ReturnType<typeof SpaceTeamsViewSchema.parse>;

export function buildInviteLink(code: string, origin?: string): string {
  const base = (origin ?? (typeof location !== 'undefined' ? location.origin : '')).replace(
    /\/+$/,
    '',
  );
  return base + '/#invite=' + encodeURIComponent(code.trim());
}

export function defaultInviteExpiryLocal(daysAhead = 7): string {
  const date = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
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
