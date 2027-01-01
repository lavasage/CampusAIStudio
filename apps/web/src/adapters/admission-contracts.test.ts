import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY } from '@campus-ai/shared';
import {
  AppealItemSchema,
  CreateAppealSchema,
  CreateInvitationSchema,
  DecideIdentityClaimSchema,
  IdentityClaimListSchema,
  ROSTER_ADMISSION_STATUSES,
  ResolveAppealSchema,
  RespondInvitationSchema,
  RestoreMemberSchema,
  SpaceAdmissionViewSchema,
  SpaceTeamsViewSchema,
  StudentInvitationListSchema,
  TeamAutoActionSchema,
  TeamConfigureActionSchema,
  TeamCreateActionSchema,
  TeamDissolveActionSchema,
  TeamJoinActionSchema,
  TeamLeaderActionSchema,
  TeamLeaveActionSchema,
  TeamRenameActionSchema,
  buildInviteLink,
  isValidGuestName,
} from './admission-contracts.js';
import { ExtendedPublishAssignmentSchema } from './contracts.js';
import { RequestError } from './http.js';
import {
  acceptAppeal,
  autoAssignSpaceTeams,
  configureSpaceTeams,
  createAppeal,
  createSpaceInvitation,
  createSpaceTeam,
  decideIdentityClaim,
  decideSpaceJoinRequest,
  dissolveSpaceTeam,
  fetchAppeals,
  fetchIdentityClaims,
  fetchSpaceAdmission,
  fetchSpaceTeams,
  fetchStudentInvitations,
  fetchStudentProjectOffers,
  joinSpaceTeam,
  leaveSpaceTeam,
  previewStudentInvitation,
  renameSpaceTeam,
  resolveAppeal,
  respondStudentInvitation,
  restoreSpaceMember,
  revokeSpaceInvitation,
  setSpaceTeamLeader,
} from '../admission-actions.js';

describe('admission, invitation and team contracts (P0-11~15 / P1-05)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('validates identity claims and requires a non-empty decision reason', () => {
    const parsed = IdentityClaimListSchema.parse([
      {
        id: 'claim-1',
        studentNumber: 'S2401',
        name: 'Alex',
        status: 'PENDING',
        reason: null,
      },
      {
        id: 'claim-2',
        studentNumber: 'S2402',
        name: 'Sam',
        status: 'CONFLICT',
        reason: 'Number already bound',
      },
    ]);
    expect(parsed).toHaveLength(2);
    expect(
      DecideIdentityClaimSchema.parse({ approve: true, reason: 'Verified on roster' }),
    ).toEqual({
      approve: true,
      reason: 'Verified on roster',
    });
    expect(DecideIdentityClaimSchema.safeParse({ approve: false, reason: '   ' }).success).toBe(
      false,
    );
  });

  it('parses all 7 roster admission statuses, invitations, requests and candidates', () => {
    const view = SpaceAdmissionViewSchema.parse({
      roster: ROSTER_ADMISSION_STATUSES.map((status, idx) => ({
        studentNumber: 'S240' + (idx + 1),
        name: 'Student ' + (idx + 1),
        status,
      })),
      invitations: [
        {
          id: 'inv-1',
          code: 'ABCDEF1234567890ABCDEF1234567890',
          mode: 'ROSTER',
          status: 'OPEN',
          expiresAt: '2027-01-01T00:00:00.000Z',
          memberLimit: 60,
          description: 'Fall roster',
          identity: null,
          targetName: null,
        },
      ],
      requests: [{ id: 'req-1', studentNumber: 'S2499', name: 'Jordan', status: 'PENDING' }],
      candidates: [{ id: 'usr-1', studentNumber: 'S2401', name: 'Alex' }],
    });
    expect(view.roster).toHaveLength(7);
    expect(view.invitations[0]?.code).toHaveLength(32);
    expect(
      RestoreMemberSchema.parse({ studentNumber: 'S2406', reason: 'Confirmed rejoin' }),
    ).toEqual({ studentNumber: 'S2406', reason: 'Confirmed rejoin' });
    expect(RestoreMemberSchema.safeParse({ studentNumber: 'S2406', reason: '' }).success).toBe(
      false,
    );
  });

  it('validates course invitations, targeted project invitations and local invite links', () => {
    expect(
      CreateInvitationSchema.parse({
        mode: 'REVIEW',
        expiresAt: '2027-02-01T12:00:00.000Z',
        memberLimit: 30,
      }),
    ).toMatchObject({ mode: 'REVIEW', memberLimit: 30 });

    expect(
      CreateInvitationSchema.safeParse({
        mode: 'TARGET',
        expiresAt: '2027-02-01T12:00:00.000Z',
      }).success,
    ).toBe(false);

    expect(
      CreateInvitationSchema.parse({
        mode: 'TARGET',
        expiresAt: '2027-02-01T12:00:00.000Z',
        targetId: 'stu-1',
        identity: 'Art Lead',
        description: 'Short film project',
      }),
    ).toMatchObject({ mode: 'TARGET', targetId: 'stu-1', identity: 'Art Lead' });

    // External project invitation by phone (mutually exclusive with targetId)
    expect(
      CreateInvitationSchema.parse({
        mode: 'TARGET',
        expiresAt: '2027-02-01T12:00:00.000Z',
        phone: '13800138000',
        identity: 'Guest Colorist',
      }),
    ).toMatchObject({ mode: 'TARGET', phone: '13800138000', identity: 'Guest Colorist' });

    expect(
      CreateInvitationSchema.safeParse({
        mode: 'TARGET',
        expiresAt: '2027-02-01T12:00:00.000Z',
        targetId: 'stu-1',
        phone: '13800138000',
      }).success,
    ).toBe(false);

    expect(
      CreateInvitationSchema.safeParse({
        mode: 'OPEN',
        expiresAt: '2027-02-01T12:00:00.000Z',
        phone: '13800138000',
      }).success,
    ).toBe(false);

    expect(isValidGuestName('External Guest')).toBe(true);
    expect(isValidGuestName('   ')).toBe(false);
    expect(isValidGuestName('<script>')).toBe(false);
    expect(
      RespondInvitationSchema.parse({ code: 'abc123', accept: true, name: 'External Guest' }),
    ).toEqual({ code: 'abc123', accept: true, name: 'External Guest' });
    expect(
      RespondInvitationSchema.safeParse({ code: 'abc123', accept: true, name: '<bad>' }).success,
    ).toBe(false);

    expect(buildInviteLink('CODE1234', 'https://campus.example.edu/')).toBe(
      'https://campus.example.edu/#invite=CODE1234',
    );
  });

  it('validates student invitation views, team rules, team actions and groupWork assignment flag', () => {
    const invites = StudentInvitationListSchema.parse([
      {
        id: 'inv-p1',
        code: 'TARGETCODE01',
        name: 'Short Film Studio',
        type: 'PROJECT',
        ownerName: 'Prof. Chen',
        mode: 'TARGET',
        status: 'OPEN',
        identity: 'Storyboard',
        description: 'Join production',
        expiresAt: '2027-03-01T00:00:00.000Z',
        quotaRule: 'SHARED_LIMIT',
      },
    ]);
    expect(invites[0]?.quotaRule).toBe('SHARED_LIMIT');

    const teamsView = SpaceTeamsViewSchema.parse({
      rules: {
        minSize: 2,
        maxSize: 5,
        maxGroups: 10,
        allowCreate: true,
        allowJoin: true,
        locked: false,
        deadline: null,
      },
      teams: [{ id: 'grp-1', name: 'Unit A', size: 3, points: '420', leaderId: 'stu-1' }],
      myGroupId: 'grp-1',
    });
    expect(teamsView.teams[0]?.points).toBe('420');

    expect(
      TeamConfigureActionSchema.safeParse({
        action: 'CONFIGURE',
        rules: {
          minSize: 5,
          maxSize: 2,
          maxGroups: 10,
          allowCreate: true,
          allowJoin: true,
          locked: false,
          deadline: null,
        },
      }).success,
    ).toBe(false);

    expect(TeamAutoActionSchema.parse({ action: 'AUTO', size: 4 })).toEqual({
      action: 'AUTO',
      size: 4,
    });
    expect(TeamCreateActionSchema.parse({ action: 'CREATE', name: 'Team One' })).toEqual({
      action: 'CREATE',
      name: 'Team One',
    });
    expect(TeamJoinActionSchema.parse({ action: 'JOIN', groupId: 'grp-1' })).toEqual({
      action: 'JOIN',
      groupId: 'grp-1',
    });
    expect(TeamLeaveActionSchema.parse({ action: 'LEAVE' })).toEqual({ action: 'LEAVE' });
    expect(TeamDissolveActionSchema.parse({ action: 'DISSOLVE', groupId: 'grp-1' })).toEqual({
      action: 'DISSOLVE',
      groupId: 'grp-1',
    });
    expect(
      TeamLeaderActionSchema.parse({ action: 'LEADER', userId: 'stu-1', groupId: 'grp-1' }),
    ).toEqual({ action: 'LEADER', userId: 'stu-1', groupId: 'grp-1' });
    expect(
      TeamRenameActionSchema.parse({ action: 'RENAME', groupId: 'grp-1', name: 'Renamed Unit' }),
    ).toEqual({ action: 'RENAME', groupId: 'grp-1', name: 'Renamed Unit' });
    expect(
      TeamRenameActionSchema.safeParse({ action: 'RENAME', groupId: 'grp-1', name: '   ' }).success,
    ).toBe(false);

    const groupAsgn = ExtendedPublishAssignmentSchema.parse({
      title: 'Team Film',
      billingUnit: 'PER_STEP',
      isClassroomMode: true,
      allowedModelIds: ['seedream-5.5'],
      groupWork: true,
    });
    expect(groupAsgn.groupWork).toBe(true);
  });

  it('calls real admission, invitation and team API paths', async () => {
    const sampleInvite = {
      id: 'inv-1',
      code: 'CODE32CHARS000000000000000000001',
      name: 'Visual Story',
      type: 'COURSE',
      ownerName: 'Prof. Lin',
      mode: 'OPEN',
      status: 'OPEN',
      identity: null,
      description: null,
      expiresAt: '2027-02-01T00:00:00.000Z',
      quotaRule: 'PERSONAL',
    };
    const sampleTeams = {
      rules: {
        minSize: 1,
        maxSize: 4,
        maxGroups: 8,
        allowCreate: true,
        allowJoin: true,
        locked: false,
        deadline: null,
      },
      teams: [],
      myGroupId: null,
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ id: 'claim-1' }))
      .mockResolvedValueOnce(
        Response.json({ roster: [], invitations: [], requests: [], candidates: [] }),
      )
      .mockResolvedValueOnce(Response.json({ id: 'mem-1' }))
      .mockResolvedValueOnce(
        Response.json({ id: 'inv-1', code: 'CODE32CHARS000000000000000000001' }),
      )
      .mockResolvedValueOnce(Response.json({ id: 'inv-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'req-1' }))
      .mockResolvedValueOnce(Response.json([sampleInvite]))
      .mockResolvedValueOnce(Response.json(sampleInvite))
      .mockResolvedValueOnce(Response.json({ status: 'ACCEPTED' }))
      .mockResolvedValueOnce(Response.json(sampleTeams))
      .mockResolvedValueOnce(Response.json({ id: 'sp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'sp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchIdentityClaims();
    await decideIdentityClaim('claim-1', { approve: true, reason: 'Matched roster' });
    await fetchSpaceAdmission('sp-1');
    await restoreSpaceMember('sp-1', { studentNumber: 'S2401', reason: 'Re-enrolled' });
    await createSpaceInvitation('sp-1', {
      mode: 'OPEN',
      expiresAt: '2027-02-01T00:00:00.000Z',
    });
    await revokeSpaceInvitation('sp-1', 'inv-1');
    await decideSpaceJoinRequest('sp-1', 'req-1', true);
    await fetchStudentInvitations();
    await previewStudentInvitation('CODE32CHARS000000000000000000001');
    await respondStudentInvitation({ code: 'CODE32CHARS000000000000000000001', accept: true });
    await fetchSpaceTeams('sp-1');
    await configureSpaceTeams('sp-1', sampleTeams.rules);
    await autoAssignSpaceTeams('sp-1', 3);
    await createSpaceTeam('sp-1', 'Group A');
    await joinSpaceTeam('sp-1', 'grp-1');
    await leaveSpaceTeam('sp-1');
    await dissolveSpaceTeam('sp-1', 'grp-1');
    await setSpaceTeamLeader('sp-1', { userId: 'stu-1', groupId: 'grp-1' });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/identity-claims',
      '/api/v1/identity-claims/claim-1/decide',
      '/api/v1/spaces/sp-1/admission',
      '/api/v1/spaces/sp-1/restore-member',
      '/api/v1/spaces/sp-1/invitations',
      '/api/v1/spaces/sp-1/invitations/inv-1/revoke',
      '/api/v1/spaces/sp-1/requests/req-1/decide',
      '/api/v1/student/invitations',
      '/api/v1/student/invitations/preview',
      '/api/v1/student/invitations/respond',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/spaces/sp-1/teams',
    ]);
  });

  it('calls external project offer, team rename and appeals endpoints with strict schemas', async () => {
    const sampleOffer = {
      id: 'inv-ext-1',
      code: '0123456789abcdef0123456789abcdef',
      name: 'External Film',
      type: 'PROJECT',
      ownerName: 'Prof. Wang',
      mode: 'TARGET',
      status: 'OPEN',
      identity: 'Guest Editor',
      description: 'Color grading',
      expiresAt: '2027-05-01T00:00:00.000Z',
      quotaRule: 'SHARED_LIMIT',
    };
    const sampleAppeal = {
      id: 'apl-1',
      runId: 'run-1',
      spaceId: 'sp-1',
      reason: 'Output artifact incomplete',
      status: 'OPEN',
      result: null,
      createdAt: '2027-01-10T08:00:00.000Z',
      acceptedAt: null,
      resolvedAt: null,
      runStatus: 'PARTIAL_SUCCEEDED',
      frozenPoints: 0,
      settledPoints: 40,
      releasedPoints: 20,
      feeReview: false,
      feeNodeIds: [],
    };

    expect(AppealItemSchema.parse(sampleAppeal).status).toBe('OPEN');
    expect(CreateAppealSchema.safeParse({ runId: 'run-1', reason: '' }).success).toBe(false);
    expect(CreateAppealSchema.safeParse({ runId: 'run-1', reason: 'a'.repeat(501) }).success).toBe(
      false,
    );
    expect(ResolveAppealSchema.safeParse({ result: '' }).success).toBe(false);
    expect(ResolveAppealSchema.safeParse({ result: 'b'.repeat(501) }).success).toBe(false);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: 'inv-ext-1', code: sampleOffer.code }))
      .mockResolvedValueOnce(Response.json([sampleOffer]))
      .mockResolvedValueOnce(Response.json({ status: 'ACCEPTED' }))
      .mockResolvedValueOnce(Response.json({ id: 'grp-1' }))
      .mockResolvedValueOnce(Response.json([sampleAppeal]))
      .mockResolvedValueOnce(Response.json([sampleAppeal]))
      .mockResolvedValueOnce(Response.json(sampleAppeal))
      .mockResolvedValueOnce(
        Response.json({
          ...sampleAppeal,
          status: 'ACCEPTED',
          acceptedAt: '2027-01-10T09:00:00.000Z',
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...sampleAppeal,
          status: 'RESOLVED',
          acceptedAt: '2027-01-10T09:00:00.000Z',
          resolvedAt: '2027-01-10T10:00:00.000Z',
          result: 'Verified billing breakdown',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await createSpaceInvitation('sp-1', {
      mode: 'TARGET',
      phone: '+86 138-0013-8000',
      expiresAt: '2027-05-01T00:00:00.000Z',
      identity: 'Guest Editor',
    });
    await expect(fetchStudentProjectOffers()).resolves.toHaveLength(1);
    await expect(
      respondStudentInvitation({ code: sampleOffer.code, accept: true, name: 'Lin Guest' }),
    ).resolves.toEqual({ status: 'ACCEPTED' });
    await renameSpaceTeam('sp-1', { groupId: 'grp-1', name: 'New Team Name' });
    await expect(fetchAppeals()).resolves.toHaveLength(1);
    await expect(fetchAppeals('sp-1')).resolves.toHaveLength(1);
    await expect(createAppeal({ runId: 'run-1', reason: 'Billing check' })).resolves.toMatchObject({
      status: 'OPEN',
    });
    await expect(acceptAppeal('apl-1')).resolves.toMatchObject({ status: 'ACCEPTED' });
    await expect(
      resolveAppeal('apl-1', { result: 'Verified billing breakdown' }),
    ).resolves.toMatchObject({ status: 'RESOLVED' });

    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/spaces/sp-1/invitations',
      '/api/v1/student/project-offers',
      '/api/v1/student/invitations/respond',
      '/api/v1/spaces/sp-1/teams',
      '/api/v1/appeals',
      '/api/v1/appeals?spaceId=sp-1',
      '/api/v1/appeals',
      '/api/v1/appeals/apl-1/accept',
      '/api/v1/appeals/apl-1/resolve',
    ]);

    for (const code of [
      'APPEAL_EXISTS',
      'APPEAL_NOT_ACCEPTED',
      'APPEAL_RESOLVED',
      'FEE_REVIEW_PENDING',
    ] as const) {
      expect(new RequestError(409, code).message).toBe(COPY.errors.api[code]);
    }
  });
});
