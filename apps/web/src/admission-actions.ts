import { api, segment } from './adapters/http.js';
import { MutationAckSchema } from './adapters/contracts.js';
import {
  CreateInvitationSchema,
  DecideIdentityClaimSchema,
  DecideJoinRequestSchema,
  IdentityClaimListSchema,
  InvitationCreatedSchema,
  PreviewInvitationSchema,
  RespondInvitationResultSchema,
  RespondInvitationSchema,
  RestoreMemberSchema,
  SpaceAdmissionViewSchema,
  SpaceTeamsViewSchema,
  StudentInvitationItemSchema,
  StudentInvitationListSchema,
  TeamAutoActionSchema,
  TeamConfigureActionSchema,
  TeamCreateActionSchema,
  TeamDissolveActionSchema,
  TeamJoinActionSchema,
  TeamLeaderActionSchema,
  TeamLeaveActionSchema,
  type IdentityClaimItem,
  type InviteMode,
  type RespondInvitationResult,
  type SpaceAdmissionView,
  type SpaceTeamsView,
  type StudentInvitationItem,
  type TeamRulesWrite,
} from './adapters/admission-contracts.js';

export async function fetchIdentityClaims(signal?: AbortSignal): Promise<IdentityClaimItem[]> {
  return api('/identity-claims', IdentityClaimListSchema, { signal });
}

export async function decideIdentityClaim(
  claimId: string,
  input: { approve: boolean; reason: string },
  signal?: AbortSignal,
) {
  const body = DecideIdentityClaimSchema.parse(input);
  return api('/identity-claims/' + segment(claimId) + '/decide', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function fetchSpaceAdmission(
  spaceId: string,
  signal?: AbortSignal,
): Promise<SpaceAdmissionView> {
  return api('/spaces/' + segment(spaceId) + '/admission', SpaceAdmissionViewSchema, { signal });
}

export async function restoreSpaceMember(
  spaceId: string,
  input: { studentNumber: string; reason: string },
  signal?: AbortSignal,
) {
  const body = RestoreMemberSchema.parse(input);
  return api('/spaces/' + segment(spaceId) + '/restore-member', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function createSpaceInvitation(
  spaceId: string,
  input: {
    mode: InviteMode;
    expiresAt: string;
    memberLimit?: number;
    targetId?: string;
    description?: string;
    identity?: string;
  },
  signal?: AbortSignal,
) {
  const body = CreateInvitationSchema.parse(input);
  return api('/spaces/' + segment(spaceId) + '/invitations', InvitationCreatedSchema, {
    body,
    post: true,
    signal,
  });
}

export async function revokeSpaceInvitation(
  spaceId: string,
  invitationId: string,
  signal?: AbortSignal,
) {
  return api(
    '/spaces/' + segment(spaceId) + '/invitations/' + segment(invitationId) + '/revoke',
    MutationAckSchema,
    { body: {}, post: true, signal },
  );
}

export async function decideSpaceJoinRequest(
  spaceId: string,
  requestId: string,
  approve: boolean,
  signal?: AbortSignal,
) {
  const body = DecideJoinRequestSchema.parse({ approve });
  return api(
    '/spaces/' + segment(spaceId) + '/requests/' + segment(requestId) + '/decide',
    MutationAckSchema,
    { body, post: true, signal },
  );
}

export async function fetchStudentInvitations(
  signal?: AbortSignal,
): Promise<StudentInvitationItem[]> {
  return api('/student/invitations', StudentInvitationListSchema, { signal });
}

export async function previewStudentInvitation(
  code: string,
  signal?: AbortSignal,
): Promise<StudentInvitationItem> {
  const body = PreviewInvitationSchema.parse({ code });
  return api('/student/invitations/preview', StudentInvitationItemSchema, {
    body,
    post: true,
    signal,
  });
}

export async function respondStudentInvitation(
  input: { code: string; accept: boolean },
  signal?: AbortSignal,
): Promise<RespondInvitationResult> {
  const body = RespondInvitationSchema.parse(input);
  return api('/student/invitations/respond', RespondInvitationResultSchema, {
    body,
    post: true,
    signal,
  });
}

export async function fetchSpaceTeams(
  spaceId: string,
  signal?: AbortSignal,
): Promise<SpaceTeamsView> {
  return api('/spaces/' + segment(spaceId) + '/teams', SpaceTeamsViewSchema, { signal });
}

export async function configureSpaceTeams(
  spaceId: string,
  rules: TeamRulesWrite,
  signal?: AbortSignal,
) {
  const body = TeamConfigureActionSchema.parse({ action: 'CONFIGURE', rules });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function autoAssignSpaceTeams(spaceId: string, size: number, signal?: AbortSignal) {
  const body = TeamAutoActionSchema.parse({ action: 'AUTO', size });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function createSpaceTeam(spaceId: string, name: string, signal?: AbortSignal) {
  const body = TeamCreateActionSchema.parse({ action: 'CREATE', name });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function joinSpaceTeam(spaceId: string, groupId: string, signal?: AbortSignal) {
  const body = TeamJoinActionSchema.parse({ action: 'JOIN', groupId });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function leaveSpaceTeam(spaceId: string, signal?: AbortSignal) {
  const body = TeamLeaveActionSchema.parse({ action: 'LEAVE' });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function dissolveSpaceTeam(spaceId: string, groupId: string, signal?: AbortSignal) {
  const body = TeamDissolveActionSchema.parse({ action: 'DISSOLVE', groupId });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}

export async function setSpaceTeamLeader(
  spaceId: string,
  input: { userId: string; groupId: string },
  signal?: AbortSignal,
) {
  const body = TeamLeaderActionSchema.parse({
    action: 'LEADER',
    userId: input.userId,
    groupId: input.groupId,
  });
  return api('/spaces/' + segment(spaceId) + '/teams', MutationAckSchema, {
    body,
    post: true,
    signal,
  });
}
