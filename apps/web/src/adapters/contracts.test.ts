import { describe, expect, it } from 'vitest';
import { COPY } from '@campus-ai/shared';
import {
  AccountListSchema,
  CreateAccountSchema,
  ExtendedAssignmentViewSchema,
  ExtendedPublishAssignmentSchema,
  RenameSpaceSchema,
  UpdateAccountStatusSchema,
  UpdateAssignmentSchema,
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

  it('extends PublishAssignmentSchema with optional requirements and UTC dueAt', () => {
    expect(ExtendedPublishAssignmentSchema.parse(basePublish)).toEqual(basePublish);
    expect(
      ExtendedPublishAssignmentSchema.parse({
        ...basePublish,
        requirements: '  Deliver 4 shots in 16:9  ',
        dueAt: '2027-01-12T15:30:00.000Z',
      }),
    ).toEqual({
      ...basePublish,
      requirements: 'Deliver 4 shots in 16:9',
      dueAt: '2027-01-12T15:30:00.000Z',
    });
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
      extraServerField: 'ignored-safely',
    };
    expect(ExtendedAssignmentViewSchema.parse(extended)).toMatchObject({
      id: 'asgn-1',
      requirements: 'Submit still frames',
      dueAt: '2027-01-12T15:30:00.000Z',
    });
  });

  it('validates assignment update and space rename payloads', () => {
    expect(
      UpdateAssignmentSchema.parse({
        title: '  Updated Title  ',
        requirements: '',
        dueAt: null,
        isOpen: false,
      }),
    ).toEqual({
      title: 'Updated Title',
      requirements: '',
      dueAt: null,
      isOpen: false,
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
});
