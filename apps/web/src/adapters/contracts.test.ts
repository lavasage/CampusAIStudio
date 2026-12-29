import { describe, expect, it, vi } from 'vitest';
import { defaultInviteExpiryLocal } from './admission-contracts.js';
import { COPY } from '@campus-ai/shared';
import {
  AccountListSchema,
  AddAssistantSchema,
  CreateAccountSchema,
  CreateSemesterSchema,
  ExtendedAssignmentViewSchema,
  ExtendedPublishAssignmentSchema,
  ExtendedSubmitRunSchema,
  ExtendedSupplementViewSchema,
  HealthStatusSchema,
  RenameSpaceSchema,
  SetSpaceGroupSchema,
  SpaceAssistantListSchema,
  SpaceGroupListSchema,
  SpacePolicySchema,
  SpacePolicyWriteSchema,
  UpdateAccountStatusSchema,
  UpdateAssignmentSchema,
  buildLimitsObject,
  formatDueAt,
  fromDatetimeLocalValue,
  isPastDue,
  toDatetimeLocalValue,
} from './contracts.js';

describe('incremental frontend zod contracts', () => {
  const basePublish = {
    title: 'Storyboard 01',
    isClassroomMode: true,
    allowedModelIds: ['seedream-5.5'],
    billingUnit: 'PER_STEP' as const,
  };

  it('extends PublishAssignmentSchema with optional requirements, dueAt, stage and limits', () => {
    expect(ExtendedPublishAssignmentSchema.parse(basePublish)).toEqual(basePublish);
    expect(
      ExtendedPublishAssignmentSchema.parse({
        ...basePublish,
        requirements: '  Deliver 4 shots in 16:9  ',
        dueAt: '2027-01-12T15:30:00.000Z',
        stage: '  Draft  ',
        limits: {
          perRun: 2,
          perDay: 10,
          concurrent: 1,
          maxSeconds: 5,
          resolutions: ['720p', '1080p'],
        },
      }),
    ).toEqual({
      ...basePublish,
      requirements: 'Deliver 4 shots in 16:9',
      dueAt: '2027-01-12T15:30:00.000Z',
      stage: 'Draft',
      limits: {
        perRun: 2,
        perDay: 10,
        concurrent: 1,
        maxSeconds: 5,
        resolutions: ['720p', '1080p'],
      },
    });
    expect(
      ExtendedPublishAssignmentSchema.safeParse({
        ...basePublish,
        limits: { concurrent: 3 },
      }).success,
    ).toBe(false);
    expect(
      ExtendedPublishAssignmentSchema.safeParse({
        ...basePublish,
        requirements: 'x'.repeat(4001),
      }).success,
    ).toBe(false);
    expect(
      ExtendedPublishAssignmentSchema.safeParse({
        ...basePublish,
        dueAt: 'not-a-date',
      }).success,
    ).toBe(false);
  });

  it('parses both legacy and extended AssignmentView payloads', () => {
    const legacy = { ...basePublish, id: 'asgn-1', isOpen: true };
    expect(ExtendedAssignmentViewSchema.parse(legacy)).toEqual(legacy);

    const extended = {
      ...legacy,
      requirements: 'Submit still frames',
      dueAt: '2027-01-12T15:30:00.000Z',
      stage: 'Final',
      limits: { perRun: 3, resolutions: ['720p'] },
      extraServerField: 'ignored-safely',
    };
    expect(ExtendedAssignmentViewSchema.parse(extended)).toMatchObject({
      id: 'asgn-1',
      requirements: 'Submit still frames',
      dueAt: '2027-01-12T15:30:00.000Z',
      stage: 'Final',
      limits: { perRun: 3, resolutions: ['720p'] },
    });
  });

  it('validates assignment update clearing stage/limits with null and space rename payloads', () => {
    expect(
      UpdateAssignmentSchema.parse({
        title: '  Updated Title  ',
        requirements: '',
        dueAt: null,
        isOpen: false,
        stage: null,
        limits: null,
      }),
    ).toEqual({
      title: 'Updated Title',
      requirements: '',
      dueAt: null,
      isOpen: false,
      stage: null,
      limits: null,
    });
    expect(
      buildLimitsObject({
        perRun: '',
        perDay: '',
        concurrent: '',
        maxSeconds: '',
        resolutions: '   ',
      }),
    ).toBeUndefined();
    expect(
      buildLimitsObject({
        perRun: '2',
        perDay: '',
        concurrent: '1',
        maxSeconds: '10',
        resolutions: '720p, 1080p, 720p',
      }),
    ).toEqual({
      perRun: 2,
      concurrent: 1,
      maxSeconds: 10,
      resolutions: ['720p', '1080p'],
    });
    expect(
      UpdateAssignmentSchema.safeParse({
        title: '   ',
        requirements: '',
        dueAt: null,
        isOpen: true,
      }).success,
    ).toBe(false);

    expect(RenameSpaceSchema.parse({ name: '  Directing 101  ' })).toEqual({
      name: 'Directing 101',
    });
    expect(RenameSpaceSchema.safeParse({ name: '' }).success).toBe(false);
    expect(RenameSpaceSchema.safeParse({ name: 'Ok', extra: true }).success).toBe(false);
  });

  it('validates semester creation with non-negative integers and positive total', () => {
    expect(
      CreateSemesterSchema.parse({
        termCode: '  2027-SPRING  ',
        regularPoints: 100000,
        reservePoints: 0,
      }),
    ).toEqual({
      termCode: '2027-SPRING',
      regularPoints: 100000,
      reservePoints: 0,
    });
    expect(
      CreateSemesterSchema.safeParse({
        termCode: '2027-SPRING',
        regularPoints: 0,
        reservePoints: 0,
      }).success,
    ).toBe(false);
    expect(
      CreateSemesterSchema.safeParse({
        termCode: '2027-SPRING',
        regularPoints: -1,
        reservePoints: 100,
      }).success,
    ).toBe(false);
    expect(
      CreateSemesterSchema.safeParse({
        termCode: '2027-SPRING',
        regularPoints: 10.5,
        reservePoints: 10,
      }).success,
    ).toBe(false);
  });

  it('validates student group, space policy, extended workflow steps and health status', () => {
    expect(SetSpaceGroupSchema.parse({ userId: 'u-1', groupName: '  Team A  ' })).toEqual({
      userId: 'u-1',
      groupName: 'Team A',
    });
    expect(SetSpaceGroupSchema.parse({ userId: 'u-1', groupName: null })).toEqual({
      userId: 'u-1',
      groupName: null,
    });
    expect(SpaceGroupListSchema.parse([{ userId: 'u-1', groupName: 'Team A' }])).toHaveLength(1);

    expect(
      SpacePolicySchema.parse({
        version: 2,
        warningPercent: 70,
        criticalPercent: 90,
        stopPercent: 98,
        models: [
          {
            modelId: 'seedance-2.0-mini',
            enabled: true,
            unitPoints: 300,
            resolutions: ['720p', '1080p'],
            maxSeconds: 10,
          },
        ],
        stages: [{ name: 'Draft', allowedModelIds: ['seedream-5.5'] }],
      }),
    ).toMatchObject({ version: 2 });

    expect(
      ExtendedSubmitRunSchema.parse({
        spaceId: 'sp-1',
        assignmentId: 'asgn-1',
        prompt: 'Courtyard',
        steps: [
          { modelId: 'seedance-2.0-mini', quantity: 1, resolution: '720p', durationSeconds: 5 },
        ],
      }).steps[0],
    ).toEqual({
      modelId: 'seedance-2.0-mini',
      quantity: 1,
      resolution: '720p',
      durationSeconds: 5,
    });

    expect(
      HealthStatusSchema.parse({
        status: 'ok',
        service: 'campus-ai-api',
        timestamp: '2026-12-29T08:00:00.000Z',
        pointsPerRmb: 100,
        storageProvider: 'local',
        aiGatewayProvider: 'mock',
      }).aiGatewayProvider,
    ).toBe('mock');
  });

  it('validates account list, creation password length, roles and status change', () => {
    expect(
      AccountListSchema.parse([
        {
          id: 'u-1',
          account: 'S2401',
          displayName: 'Lin He',
          role: 'STUDENT',
          status: 'ACTIVE',
        },
      ]),
    ).toHaveLength(1);

    const validCreate = {
      account: ' T009 ',
      displayName: ' Teacher Nine ',
      role: 'TEACHER' as const,
      password: 'ValidPassword123',
    };
    expect(CreateAccountSchema.parse(validCreate)).toEqual({
      account: 'T009',
      displayName: 'Teacher Nine',
      role: 'TEACHER',
      password: 'ValidPassword123',
    });
    expect(CreateAccountSchema.safeParse({ ...validCreate, password: 'short' }).success).toBe(
      false,
    );
    expect(CreateAccountSchema.safeParse({ ...validCreate, role: 'STUDENT' }).success).toBe(false);
    expect(CreateAccountSchema.safeParse({ ...validCreate, role: 'SCHOOL_ADMIN' }).success).toBe(
      false,
    );
    expect(CreateAccountSchema.safeParse({ ...validCreate, role: 'PLATFORM_OPS' }).success).toBe(
      false,
    );

    expect(UpdateAccountStatusSchema.parse({ disabled: true, reason: '  Graduated  ' })).toEqual({
      disabled: true,
      reason: 'Graduated',
    });
    expect(UpdateAccountStatusSchema.safeParse({ disabled: true, reason: '   ' }).success).toBe(
      false,
    );
  });

  it('keeps campus dates at Beijing midnight even in a different device time zone', () => {
    const instant = '2026-12-31T16:00:00.000Z';
    expect(toDatetimeLocalValue(instant)).toBe('2027-01-01T00:00');
    expect(fromDatetimeLocalValue('2027-01-01T00:00')).toBe(instant);
    expect(formatDueAt(instant)).toMatch(/2027.01.01.*00:00/);
    expect(() => fromDatetimeLocalValue('2027-02-29T09:00')).toThrow('INVALID_DUE_AT');
    expect(fromDatetimeLocalValue('2028-02-29T09:00')).toBe('2028-02-29T01:00:00.000Z');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(instant));
    try {
      expect(defaultInviteExpiryLocal()).toBe('2027-01-08T00:00');
    } finally {
      clock.mockRestore();
    }
  });

  it('converts and formats dueAt values safely without blocking overdue tasks', () => {
    expect(fromDatetimeLocalValue('')).toBeNull();
    expect(fromDatetimeLocalValue('   ')).toBeNull();
    expect(() => fromDatetimeLocalValue('invalid-date')).toThrow('INVALID_DUE_AT');

    const iso = '2027-01-12T08:30:00.000Z';
    const local = toDatetimeLocalValue(iso);
    expect(local).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(fromDatetimeLocalValue(local)).toBe(iso);

    expect(formatDueAt(null)).toBe(COPY.campus.deadlineMissing);
    expect(formatDueAt(iso)).not.toBe(COPY.campus.deadlineMissing);
    expect(isPastDue('2026-01-01T00:00:00.000Z', Date.parse('2026-12-29T00:00:00.000Z'))).toBe(
      true,
    );
    expect(isPastDue('2027-02-01T00:00:00.000Z', Date.parse('2026-12-29T00:00:00.000Z'))).toBe(
      false,
    );
    expect(isPastDue(null)).toBe(false);
  });

  it('validates manualSubmission publish/read immutability, assistants, supplements and policy writes', () => {
    expect(
      ExtendedPublishAssignmentSchema.parse({ ...basePublish, manualSubmission: true }),
    ).toMatchObject({ manualSubmission: true });
    expect(
      ExtendedAssignmentViewSchema.parse({
        ...basePublish,
        id: 'asgn-m',
        isOpen: true,
        manualSubmission: true,
      }).manualSubmission,
    ).toBe(true);
    // manualSubmission is immutable after publish
    expect(
      UpdateAssignmentSchema.safeParse({
        title: 'Title',
        requirements: '',
        dueAt: null,
        isOpen: true,
        manualSubmission: false,
      }).success,
    ).toBe(false);

    expect(AddAssistantSchema.parse({ account: '  TA01  ' })).toEqual({ account: 'TA01' });
    expect(AddAssistantSchema.safeParse({ account: '   ' }).success).toBe(false);
    expect(
      SpaceAssistantListSchema.parse([{ id: 'u-ta', displayName: 'TA One', account: 'TA01' }]),
    ).toHaveLength(1);

    expect(
      ExtendedSupplementViewSchema.parse({
        id: 'sup-1',
        registeredBy: 't-1',
        responsibleTeacherId: 't-1',
        requestedPoints: 200,
        evidence: 'Extra budget',
        status: 'REJECTED',
        approvedBy: null,
        rejectionReason: 'Not approved',
      }).rejectionReason,
    ).toBe('Not approved');

    expect(
      SpacePolicyWriteSchema.parse({
        version: 2,
        warningPercent: 70,
        criticalPercent: 90,
        stopPercent: 98,
        models: [{ modelId: 'seedream-5.5', enabled: false, unitPoints: 15 }],
        stages: [{ name: 'Draft', allowedModelIds: ['seedream-5.5'] }],
      }).version,
    ).toBe(2);
    expect(
      SpacePolicyWriteSchema.safeParse({
        version: 2,
        warningPercent: 90,
        criticalPercent: 80,
        stopPercent: 98,
        models: [],
        stages: [],
      }).success,
    ).toBe(false);
  });
});
