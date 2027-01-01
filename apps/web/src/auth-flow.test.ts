import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY } from '@campus-ai/shared';
import {
  AddBackupContactSchema,
  AuthSecurityViewSchema,
  PasswordWithCodeSchema,
  ReplaceContactSchema,
  SendChallengeSchema,
  SingleSchoolLoginSchema,
  SmsLoginSchema,
  StudentIdentityViewSchema,
  SubmitStudentIdentitySchema,
  detectContactChannel,
  isInternalPlaceholder,
  normalizeContact,
  sanitizePublicIdentifier,
} from './adapters/auth-contracts.js';
import { RequestError, errorText } from './adapters/http.js';
import {
  fetchAuthSecurity,
  fetchStudentIdentity,
  requestChallenge,
  submitAddBackupContact,
  submitPasswordChange,
  submitPasswordReset,
  submitRegister,
  submitReplaceContact,
  submitSingleSchoolLogin,
  submitSmsCodeLogin,
  submitStudentIdentity,
} from './auth-actions.js';
import {
  INVITE_STORAGE_KEY,
  captureInviteFromLocation,
  clearPendingInvite,
  extractInviteCode,
  getPendingInvite,
} from './invite-context.js';

const sampleUser = {
  userId: 'stu-1',
  tenantId: 'tenant-1',
  tenantName: 'Campus Academy',
  account: '13800138000',
  displayName: 'Lin He',
  role: 'STUDENT' as const,
};

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

describe('single-school authentication and contact contracts (P0-08 / P0-09 / P0-11)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('submits single-school login without tenantCode and rejects client-supplied tenantCode', async () => {
    expect(
      SingleSchoolLoginSchema.safeParse({
        tenantCode: 'SCHOOL',
        account: '13800138000',
        password: 'ValidPassword123',
      }).success,
    ).toBe(false);

    const fetchMock = vi.fn().mockResolvedValue(Response.json({ user: sampleUser }));
    vi.stubGlobal('fetch', fetchMock);
    const pending = vi.fn();
    const res = await submitSingleSchoolLogin(
      { account: ' 13800138000 ', password: ' secret password ' },
      pending,
    );
    expect(pending).toHaveBeenCalledOnce();
    expect(res).toEqual({ status: 'authenticated', user: sampleUser });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/auth/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ account: '13800138000', password: ' secret password ' }),
      }),
    );
    const sentBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect('tenantCode' in sentBody).toBe(false);
  });

  it('auto-detects and normalizes SMS and EMAIL contacts without exposing codes', () => {
    expect(detectContactChannel('13800138000')).toBe('SMS');
    expect(detectContactChannel('+86 138-0013-8000')).toBe('SMS');
    expect(normalizeContact('+86 138-0013-8000')).toBe('+8613800138000');
    expect(detectContactChannel('Student@School.EDU')).toBe('EMAIL');
    expect(normalizeContact('  Student@School.EDU  ')).toBe('student@school.edu');
    expect(detectContactChannel('not-a-contact')).toBeNull();
    expect(detectContactChannel('')).toBeNull();
  });

  it('validates challenge, register, reset, password and contact schemas strictly', () => {
    expect(
      SendChallengeSchema.parse({ contact: 'student@school.edu', purpose: 'REGISTER' }),
    ).toEqual({ contact: 'student@school.edu', purpose: 'REGISTER' });
    expect(SendChallengeSchema.safeParse({ contact: 'invalid', purpose: 'REGISTER' }).success).toBe(
      false,
    );

    const validPwd = {
      contact: '13800138000',
      code: '123456',
      password: 'StrongPassword123',
      confirmPassword: 'StrongPassword123',
    };
    expect(PasswordWithCodeSchema.parse(validPwd)).toEqual(validPwd);
    expect(
      PasswordWithCodeSchema.safeParse({ ...validPwd, password: 'short', confirmPassword: 'short' })
        .success,
    ).toBe(false);
    expect(
      PasswordWithCodeSchema.safeParse({ ...validPwd, confirmPassword: 'DifferentPassword123' })
        .success,
    ).toBe(false);

    expect(AddBackupContactSchema.parse({ contact: 'a@b.edu', code: '654321' })).toEqual({
      contact: 'a@b.edu',
      code: '654321',
    });
    expect(
      ReplaceContactSchema.parse({
        oldContact: '13800138000',
        oldCode: '111111',
        contact: 'a@b.edu',
        code: '222222',
      }),
    ).toMatchObject({ oldContact: '13800138000', contact: 'a@b.edu' });

    expect(
      AuthSecurityViewSchema.parse({
        contacts: [{ channel: 'SMS', masked: '138****8000' }],
        channels: { sms: true, email: true },
        simulated: true,
      }),
    ).toMatchObject({ simulated: true });
  });

  it('calls real auth challenge, register, reset, password, contacts, security and identity endpoints', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ sent: true }))
      .mockResolvedValueOnce(Response.json({ user: sampleUser }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        Response.json({
          contacts: [{ channel: 'EMAIL', masked: 's***@school.edu' }],
          channels: { sms: false, email: true },
          simulated: false,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(requestChallenge(' Student@School.edu ', 'REGISTER')).resolves.toEqual({
      sent: true,
    });
    await expect(
      submitRegister({
        contact: 'Student@School.edu',
        code: '123456',
        password: 'ValidPassword123',
        confirmPassword: 'ValidPassword123',
      }),
    ).resolves.toEqual({ user: sampleUser });
    await expect(
      submitPasswordReset({
        contact: '13800138000',
        code: '123456',
        password: 'ValidPassword456',
        confirmPassword: 'ValidPassword456',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      submitPasswordChange({
        contact: '13800138000',
        code: '123456',
        password: 'ValidPassword789',
        confirmPassword: 'ValidPassword789',
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      submitAddBackupContact({ contact: 'backup@school.edu', code: '112233' }),
    ).resolves.toEqual({ ok: true });
    await expect(
      submitReplaceContact({
        oldContact: '13800138000',
        oldCode: '111111',
        contact: '13900139000',
        code: '222222',
      }),
    ).resolves.toEqual({ ok: true });
    const sec = await fetchAuthSecurity();
    expect(sec.contacts[0]?.masked).toBe('s***@school.edu');
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/auth/challenges',
      '/api/v1/auth/register',
      '/api/v1/auth/reset',
      '/api/v1/auth/password',
      '/api/v1/auth/contacts',
      '/api/v1/auth/contacts',
      '/api/v1/auth/security',
    ]);
  });

  it('parses all student identity states and blocks access when identity endpoint returns 404 or 501', async () => {
    for (const status of ['UNBOUND', 'PENDING', 'VERIFIED', 'REJECTED', 'CONFLICT'] as const) {
      expect(
        StudentIdentityViewSchema.parse({
          status,
          studentNumber: status === 'UNBOUND' ? null : 'S2401',
          name: status === 'UNBOUND' ? null : 'Lin He',
          reason: status === 'CONFLICT' ? 'Duplicate number' : null,
        }).status,
      ).toBe(status);
    }
    expect(
      SubmitStudentIdentitySchema.parse({ studentNumber: ' S2401 ', name: ' Lin He ' }),
    ).toEqual({ studentNumber: 'S2401', name: 'Lin He' });
    expect(
      SubmitStudentIdentitySchema.safeParse({
        studentNumber: 'S2401',
        name: 'Lin He',
        tenantId: 'x',
      }).success,
    ).toBe(false);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ status: 'PENDING', studentNumber: 'S2401', name: 'Lin He', reason: null }),
      )
      .mockResolvedValueOnce(
        Response.json({ status: 'PENDING', studentNumber: 'S2401', name: 'Lin He', reason: null }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'NOT_FOUND' }), { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'ENDPOINT_NOT_READY' }), { status: 501 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchStudentIdentity()).resolves.toEqual({
      status: 'PENDING',
      studentNumber: 'S2401',
      name: 'Lin He',
      reason: null,
    });
    await expect(
      submitStudentIdentity({ studentNumber: 'S2401', name: 'Lin He' }),
    ).resolves.toMatchObject({ status: 'PENDING' });
    await expect(fetchStudentIdentity()).rejects.toBeInstanceOf(RequestError);
    await expect(fetchStudentIdentity()).rejects.toBeInstanceOf(RequestError);
  });

  it('hides internal ~pending placeholders from public UI identifiers', () => {
    expect(isInternalPlaceholder('~pending:01928374')).toBe(true);
    expect(isInternalPlaceholder('S2401')).toBe(false);
    expect(sanitizePublicIdentifier('~pending:01928374', '-')).toBe('-');
    expect(sanitizePublicIdentifier('~pending:xyz')).toBe('');
    expect(sanitizePublicIdentifier(' S2401 ', '-')).toBe('S2401');
    expect(sanitizePublicIdentifier(null, '-')).toBe('-');
  });

  it('supports SMS LOGIN challenge and login-code submission while translating INVALID_VERIFICATION (REQ-016 / QA-01)', async () => {
    expect(SendChallengeSchema.parse({ contact: '13800138000', purpose: 'LOGIN' })).toEqual({
      contact: '13800138000',
      purpose: 'LOGIN',
    });
    expect(SmsLoginSchema.parse({ contact: '13800138000', code: '654321' })).toEqual({
      contact: '13800138000',
      code: '654321',
    });
    expect(
      SmsLoginSchema.safeParse({ contact: 'student@school.edu', code: '654321' }).success,
    ).toBe(false);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ sent: true }))
      .mockResolvedValueOnce(Response.json({ user: sampleUser }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 'INVALID_VERIFICATION' }), { status: 400 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(requestChallenge('+86 138-0013-8000', 'LOGIN')).resolves.toEqual({ sent: true });
    await expect(
      submitSmsCodeLogin({ contact: '+86 138-0013-8000', code: '654321' }),
    ).resolves.toEqual({ user: sampleUser });
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      '/api/v1/auth/challenges',
      '/api/v1/auth/login-code',
    ]);

    await expect(
      submitSmsCodeLogin({ contact: '13800138000', code: '000000' }),
    ).rejects.toMatchObject({
      code: 'INVALID_VERIFICATION',
      message: COPY.errors.api.INVALID_VERIFICATION,
    });
    expect(errorText(new RequestError(400, 'INVALID_VERIFICATION'))).toBe(
      COPY.errors.api.INVALID_VERIFICATION,
    );
    expect(COPY.errors.api.INVALID_VERIFICATION).toBeTruthy();
    expect(COPY.login.identifiers.student.label).toContain('\u5b66\u53f7');
  });

  it('captures and preserves ?invite= and #invite= in sessionStorage across auth transitions', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', storage);

    expect(extractInviteCode({ search: '?invite=COURSE-2027_A', hash: '' })).toBe('COURSE-2027_A');
    expect(extractInviteCode({ search: '', hash: '#invite=PROJ_99' })).toBe('PROJ_99');
    expect(extractInviteCode({ search: '', hash: '#/join?invite=HASH_CODE_1' })).toBe(
      'HASH_CODE_1',
    );
    expect(extractInviteCode({ search: '?invite=bad code with spaces', hash: '' })).toBeNull();

    expect(captureInviteFromLocation({ search: '?invite=KEEP_ME_42', hash: '' })).toBe(
      'KEEP_ME_42',
    );
    expect(storage.getItem(INVITE_STORAGE_KEY)).toBe('KEEP_ME_42');
    // Subsequent page loads without query params retain the stored invite.
    expect(captureInviteFromLocation({ search: '', hash: '' })).toBe('KEEP_ME_42');
    expect(getPendingInvite()).toBe('KEEP_ME_42');
    expect(COPY.login.pendingInviteNotice).toBeTruthy();

    clearPendingInvite();
    expect(getPendingInvite()).toBeNull();
  });
});
