import { useEffect, useRef, useState, type FormEvent } from 'react';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import { Icon } from '../components/Icon.js';
import { RolePicker, type CampusRole } from '../components/RolePicker.js';
import { detectContactChannel, type SingleSchoolLoginRequest } from '../adapters/auth-contracts.js';
import { errorText } from '../adapters/http.js';
import {
  requestChallenge,
  submitPasswordReset,
  submitRegister,
  submitSingleSchoolLogin,
  submitSmsCodeLogin,
  validateSingleSchoolLogin,
  type SingleSchoolLoginState,
} from '../auth-actions.js';
import { isSmsLoginEnabled } from '../brand.js';
import { getPendingInvite } from '../invite-context.js';

const demoAccounts: Record<CampusRole, string> = {
  SCHOOL_ADMIN: 'ADM01',
  TEACHER: 'T001',
  TA: 'TA01',
  STUDENT: 'S2401',
};

const loginFields = [
  { name: 'account', autoComplete: 'username' },
  { name: 'password', autoComplete: 'current-password' },
] as const;

type AuthMode = 'login' | 'sms-login' | 'register' | 'reset';

export function LoginPage({
  onAuthenticated,
  smsLoginEnabled = isSmsLoginEnabled(),
}: {
  onAuthenticated: (user: SessionUser) => void;
  smsLoginEnabled?: boolean;
}) {
  const [mode, setMode] = useState<AuthMode>('login');
  const [role, setRole] = useState<CampusRole>('STUDENT');
  const [values, setValues] = useState<SingleSchoolLoginRequest>({
    account: '',
    password: '',
  });
  const [state, setState] = useState<SingleSchoolLoginState>({ status: 'idle' });
  const [showPassword, setShowPassword] = useState(false);

  // SMS login, Register & Reset form state
  const [contact, setContact] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [otpSending, setOtpSending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [authError, setAuthError] = useState('');
  const [authNotice, setAuthNotice] = useState('');

  const inFlight = useRef(false);
  const otpInFlight = useRef(false);
  const busy = state.status === 'submitting' || authBusy;
  const errors = state.status === 'invalid' ? state.errors : {};
  const visibility = COPY.login.passwordVisibility[showPassword ? 'hide' : 'show'];
  const newVisibility = COPY.login.passwordVisibility[showNewPassword ? 'hide' : 'show'];
  const roleName = COPY.roles[role];
  const pendingInvite = getPendingInvite();
  const fieldCopy = {
    account: COPY.login.identifiers[role === 'STUDENT' ? 'student' : 'staff'],
    password: COPY.login.fields.password,
  };
  const detectedChannel = detectContactChannel(contact);

  useEffect(() => {
    if (!smsLoginEnabled && mode === 'sms-login') {
      setMode('login');
      setAuthError('');
      setCode('');
    }
  }, [smsLoginEnabled, mode]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  function switchMode(nextMode: AuthMode, keepNotice = false) {
    setMode(nextMode);
    setAuthError('');
    if (!keepNotice) setAuthNotice('');
    setCode('');
    setNewPassword('');
    setConfirmPassword('');
    setShowNewPassword(false);
    setState({ status: 'idle' });
    if (nextMode === 'register' || nextMode === 'reset') setRole('STUDENT');
  }

  function selectRole(next: CampusRole) {
    if (mode !== 'login' && mode !== 'sms-login') switchMode('login');
    if (next === role) return;
    setRole(next);
    setValues({ account: '', password: '' });
    setShowPassword(false);
    setState({ status: 'idle' });
    setAuthNotice('');
  }

  function changeField(name: keyof SingleSchoolLoginRequest, value: string) {
    const next = { ...values, [name]: value };
    setValues(next);
    if (state.status === 'invalid') {
      const validation = validateSingleSchoolLogin(next, fieldCopy);
      setState(validation.status === 'invalid' ? validation : { status: 'idle' });
    } else if (state.status === 'error') {
      setState({ status: 'idle' });
    }
  }

  function fillDemo() {
    setValues({ account: demoAccounts[role], password: 'CampusDemo2026' });
    setShowPassword(false);
    setState({ status: 'idle' });
  }

  async function handleLoginSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    inFlight.current = true;
    setAuthNotice('');
    try {
      const result = await submitSingleSchoolLogin(
        values,
        () => setState({ status: 'submitting' }),
        fieldCopy,
      );
      if (result.status === 'authenticated') {
        onAuthenticated(result.user);
        return;
      }
      setState(result);
      if (result.status === 'invalid') {
        const first = loginFields.find(({ name }) => result.errors[name]?.length);
        const control = first && form.elements.namedItem(first.name);
        if (control instanceof HTMLInputElement) control.focus();
      }
    } finally {
      inFlight.current = false;
    }
  }

  async function handleSendCode() {
    if (otpInFlight.current || inFlight.current || otpSending || authBusy || cooldown > 0) return;
    setAuthError('');
    setAuthNotice('');
    const isSmsOnly = mode === 'sms-login';
    const channel = detectContactChannel(contact);
    if (isSmsOnly ? channel !== 'SMS' : !channel) {
      setAuthError(isSmsOnly ? COPY.login.phoneInvalid : COPY.login.contactInvalid);
      return;
    }
    otpInFlight.current = true;
    setOtpSending(true);
    try {
      const purpose = mode === 'sms-login' ? 'LOGIN' : mode === 'register' ? 'REGISTER' : 'RESET';
      await requestChallenge(contact, purpose);
      setCooldown(60);
      setAuthNotice(isSmsOnly ? COPY.login.smsCodeSent : COPY.login.codeSent);
    } catch (err) {
      setAuthError(errorText(err));
    } finally {
      otpInFlight.current = false;
      setOtpSending(false);
    }
  }

  async function handleSmsLoginSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || authBusy) return;
    setAuthError('');
    setAuthNotice('');
    if (detectContactChannel(contact) !== 'SMS') {
      setAuthError(COPY.login.phoneInvalid);
      return;
    }
    if (!code.trim()) {
      setAuthError(COPY.login.codeRequired);
      return;
    }
    inFlight.current = true;
    setAuthBusy(true);
    try {
      const { user } = await submitSmsCodeLogin({ contact, code });
      onAuthenticated(user);
    } catch (err) {
      setAuthError(errorText(err));
    } finally {
      inFlight.current = false;
      setAuthBusy(false);
    }
  }

  async function handleAuthFlowSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || authBusy) return;
    setAuthError('');
    setAuthNotice('');
    if (!detectContactChannel(contact)) {
      setAuthError(COPY.login.contactInvalid);
      return;
    }
    if (!code.trim()) {
      setAuthError(COPY.login.codeRequired);
      return;
    }
    if (newPassword.length < 12) {
      setAuthError(COPY.login.passwordMinLength);
      return;
    }
    if (newPassword !== confirmPassword) {
      setAuthError(COPY.login.passwordMismatch);
      return;
    }
    inFlight.current = true;
    setAuthBusy(true);
    try {
      if (mode === 'register') {
        const { user } = await submitRegister({
          contact,
          code,
          password: newPassword,
          confirmPassword,
        });
        onAuthenticated(user);
      } else {
        await submitPasswordReset({
          contact,
          code,
          password: newPassword,
          confirmPassword,
        });
        setValues({ account: contact.trim(), password: '' });
        setAuthNotice(COPY.login.resetSuccess);
        switchMode('login', true);
      }
    } catch (err) {
      setAuthError(errorText(err));
    } finally {
      inFlight.current = false;
      setAuthBusy(false);
    }
  }

  const isSignInMode = mode === 'login' || mode === 'sms-login';

  return (
    <>
      <RolePicker role={role} disabled={busy} onSelect={selectRole} />
      <section className="login-panel" id="role-login" aria-labelledby="login-title">
        {pendingInvite && (
          <p className="login-notice" role="status">
            {COPY.login.pendingInviteNotice}
          </p>
        )}
        <div className="panel-heading" aria-live="polite" aria-atomic="true">
          <span className="role-emblem">
            <Icon name={isSignInMode ? role : 'STUDENT'} />
          </span>
          <h2 id="login-title">
            {mode === 'register'
              ? COPY.login.registerTitle
              : mode === 'reset'
                ? COPY.login.resetTitle
                : mode === 'sms-login'
                  ? COPY.login.smsLoginTitle
                  : formatCopy(COPY.login.title, { role: roleName })}
          </h2>
          {mode !== 'login' && (
            <p className="login-intro">
              {mode === 'register'
                ? COPY.login.registerIntro
                : mode === 'reset'
                  ? COPY.login.resetIntro
                  : COPY.login.smsLoginIntro}
            </p>
          )}
        </div>

        {isSignInMode && smsLoginEnabled && (
          <div className="login-method-tabs" role="tablist" aria-label={COPY.login.submit}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'login'}
              className={mode === 'login' ? 'on' : ''}
              disabled={busy}
              onClick={() => switchMode('login')}
            >
              {COPY.login.passwordLoginTab}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'sms-login'}
              className={mode === 'sms-login' ? 'on' : ''}
              disabled={busy}
              onClick={() => switchMode('sms-login')}
            >
              {COPY.login.smsLoginTab}
            </button>
          </div>
        )}

        {mode === 'login' ? (
          <>
            {authNotice && (
              <p className="login-notice" role="status">
                {authNotice}
              </p>
            )}
            <form noValidate onSubmit={handleLoginSubmit} aria-busy={busy}>
              <fieldset className="login-fields" disabled={busy}>
                {loginFields.map(({ name, autoComplete }) => (
                  <div className="field" key={name}>
                    <label htmlFor={name}>{fieldCopy[name].label}</label>
                    <div className={name === 'password' ? 'password-input' : undefined}>
                      <input
                        id={name}
                        name={name}
                        type={name === 'password' && !showPassword ? 'password' : 'text'}
                        autoComplete={autoComplete}
                        autoCapitalize="none"
                        spellCheck={false}
                        required
                        value={values[name]}
                        placeholder={fieldCopy[name].placeholder}
                        aria-invalid={Boolean(errors[name])}
                        aria-describedby={errors[name] ? `${name}-error` : undefined}
                        onChange={(event) => changeField(name, event.target.value)}
                      />
                      {name === 'password' && (
                        <button
                          className="visibility-button"
                          type="button"
                          aria-label={visibility.ariaLabel}
                          title={visibility.ariaLabel}
                          onClick={() => setShowPassword(!showPassword)}
                        >
                          <Icon name={showPassword ? 'eyeOff' : 'eye'} />
                        </button>
                      )}
                    </div>
                    {errors[name] && (
                      <p className="field-error" id={`${name}-error`}>
                        {errors[name][0]}
                      </p>
                    )}
                  </div>
                ))}
              </fieldset>
              {state.status === 'error' && (
                <p className="login-error" role="alert">
                  {state.message}
                </p>
              )}
              <button type="submit" className="primary-button" disabled={busy}>
                {busy ? COPY.login.submitting : COPY.login.submit}
              </button>
            </form>
            {role === 'STUDENT' && (
              <div className="auth-mode-links">
                <button
                  type="button"
                  className="text-link-button"
                  disabled={busy}
                  onClick={() => switchMode('register')}
                >
                  {COPY.login.registerLink}
                </button>
                <button
                  type="button"
                  className="text-link-button"
                  disabled={busy}
                  onClick={() => switchMode('reset')}
                >
                  {COPY.login.forgotLink}
                </button>
              </div>
            )}
            {import.meta.env.VITE_CAS_DEMO === '1' && (
              <div className="demo-action">
                <button type="button" className="demo-button" disabled={busy} onClick={fillDemo}>
                  <Icon name="key" />
                  {formatCopy(COPY.login.demo.fill, { role: roleName })}
                </button>
              </div>
            )}
          </>
        ) : mode === 'sms-login' ? (
          <>
            <form noValidate onSubmit={handleSmsLoginSubmit} aria-busy={authBusy}>
              <fieldset className="login-fields" disabled={authBusy}>
                <div className="field">
                  <label htmlFor="sms-contact">{COPY.login.phoneLabel}</label>
                  <input
                    id="sms-contact"
                    name="contact"
                    type="tel"
                    inputMode="tel"
                    autoComplete="tel"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    value={contact}
                    placeholder={COPY.login.phonePlaceholder}
                    onChange={(event) => {
                      setContact(event.target.value);
                      if (authError) setAuthError('');
                    }}
                  />
                </div>
                <div className="field">
                  <label htmlFor="sms-code">{COPY.login.codeLabel}</label>
                  <div className="otp-row">
                    <input
                      id="sms-code"
                      name="code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                      value={code}
                      placeholder={COPY.login.codePlaceholder}
                      onChange={(event) => {
                        setCode(event.target.value);
                        if (authError) setAuthError('');
                      }}
                    />
                    <button
                      type="button"
                      className="otp-button"
                      disabled={otpSending || authBusy || cooldown > 0}
                      onClick={() => void handleSendCode()}
                    >
                      {otpSending
                        ? COPY.login.sendingCode
                        : cooldown > 0
                          ? formatCopy(COPY.login.resendWait, { seconds: cooldown })
                          : COPY.login.sendCode}
                    </button>
                  </div>
                  <p className="field-channel-hint">{COPY.login.purposeHint}</p>
                </div>
              </fieldset>
              {authNotice && (
                <p className="login-notice" role="status">
                  {authNotice}
                </p>
              )}
              {authError && (
                <p className="login-error" role="alert">
                  {authError}
                </p>
              )}
              <button type="submit" className="primary-button" disabled={authBusy}>
                {authBusy ? COPY.login.submitting : COPY.login.submit}
              </button>
            </form>
            {role === 'STUDENT' && (
              <div className="auth-mode-links">
                <button
                  type="button"
                  className="text-link-button"
                  disabled={authBusy}
                  onClick={() => switchMode('register')}
                >
                  {COPY.login.registerLink}
                </button>
                <button
                  type="button"
                  className="text-link-button"
                  disabled={authBusy}
                  onClick={() => switchMode('reset')}
                >
                  {COPY.login.forgotLink}
                </button>
              </div>
            )}
          </>
        ) : (
          <>
            <form noValidate onSubmit={handleAuthFlowSubmit} aria-busy={authBusy}>
              <fieldset className="login-fields" disabled={authBusy}>
                <div className="field">
                  <label htmlFor="auth-contact">{COPY.login.contactLabel}</label>
                  <input
                    id="auth-contact"
                    name="contact"
                    type="text"
                    autoComplete="username"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    value={contact}
                    placeholder={COPY.login.contactPlaceholder}
                    onChange={(event) => {
                      setContact(event.target.value);
                      if (authError) setAuthError('');
                    }}
                  />
                  {detectedChannel && (
                    <p className="field-channel-hint">
                      {COPY.login.channelDetected[detectedChannel]}
                    </p>
                  )}
                </div>
                <div className="field">
                  <label htmlFor="auth-code">{COPY.login.codeLabel}</label>
                  <div className="otp-row">
                    <input
                      id="auth-code"
                      name="code"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      required
                      value={code}
                      placeholder={COPY.login.codePlaceholder}
                      onChange={(event) => {
                        setCode(event.target.value);
                        if (authError) setAuthError('');
                      }}
                    />
                    <button
                      type="button"
                      className="otp-button"
                      disabled={otpSending || authBusy || cooldown > 0}
                      onClick={() => void handleSendCode()}
                    >
                      {otpSending
                        ? COPY.login.sendingCode
                        : cooldown > 0
                          ? formatCopy(COPY.login.resendWait, { seconds: cooldown })
                          : COPY.login.sendCode}
                    </button>
                  </div>
                  <p className="field-channel-hint">{COPY.login.purposeHint}</p>
                </div>
                <div className="field">
                  <label htmlFor="auth-password">{COPY.login.newPasswordLabel}</label>
                  <div className="password-input">
                    <input
                      id="auth-password"
                      name="password"
                      type={showNewPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      value={newPassword}
                      placeholder={COPY.login.newPasswordPlaceholder}
                      onChange={(event) => {
                        setNewPassword(event.target.value);
                        if (authError) setAuthError('');
                      }}
                    />
                    <button
                      className="visibility-button"
                      type="button"
                      aria-label={newVisibility.ariaLabel}
                      title={newVisibility.ariaLabel}
                      onClick={() => setShowNewPassword(!showNewPassword)}
                    >
                      <Icon name={showNewPassword ? 'eyeOff' : 'eye'} />
                    </button>
                  </div>
                </div>
                <div className="field">
                  <label htmlFor="auth-confirm">{COPY.login.confirmPasswordLabel}</label>
                  <input
                    id="auth-confirm"
                    name="confirmPassword"
                    type={showNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    required
                    value={confirmPassword}
                    placeholder={COPY.login.confirmPasswordPlaceholder}
                    onChange={(event) => {
                      setConfirmPassword(event.target.value);
                      if (authError) setAuthError('');
                    }}
                  />
                </div>
              </fieldset>
              {authNotice && (
                <p className="login-notice" role="status">
                  {authNotice}
                </p>
              )}
              {authError && (
                <p className="login-error" role="alert">
                  {authError}
                </p>
              )}
              <button type="submit" className="primary-button" disabled={authBusy}>
                {authBusy
                  ? mode === 'register'
                    ? COPY.login.registering
                    : COPY.login.resetting
                  : mode === 'register'
                    ? COPY.login.registerSubmit
                    : COPY.login.resetSubmit}
              </button>
            </form>
            <div className="auth-mode-links">
              <button
                type="button"
                className="text-link-button"
                disabled={authBusy}
                onClick={() => switchMode('login')}
              >
                {COPY.login.backToLogin}
              </button>
            </div>
          </>
        )}
      </section>
    </>
  );
}
