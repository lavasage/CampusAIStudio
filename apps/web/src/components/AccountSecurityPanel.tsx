import { useEffect, useRef, useState, type FormEvent } from 'react';
import { COPY, formatCopy } from '@campus-ai/shared';
import { errorText, RequestError } from '../adapters/http.js';
import {
  detectContactChannel,
  type AuthSecurityView,
  type ChallengePurpose,
} from '../adapters/auth-contracts.js';
import {
  fetchAuthSecurity,
  requestChallenge,
  submitAddBackupContact,
  submitPasswordChange,
  submitReplaceContact,
} from '../auth-actions.js';

const secCopy = COPY.campus.security;
const loginCopy = COPY.login;

function useCooldown() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (seconds <= 0) return;
    const timer = setTimeout(() => setSeconds((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);
  return { seconds, start: () => setSeconds(60) };
}

export function AccountSecurityPanel({ onSessionRevoked }: { onSessionRevoked: () => void }) {
  const [security, setSecurity] = useState<AuthSecurityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busyAction, setBusyAction] = useState('');

  // Backup contact form
  const [addContact, setAddContact] = useState('');
  const [addCode, setAddCode] = useState('');
  const addCooldown = useCooldown();

  // Replace contact form
  const [oldContact, setOldContact] = useState('');
  const [oldCode, setOldCode] = useState('');
  const [newContact, setNewContact] = useState('');
  const [newCode, setNewCode] = useState('');
  const oldCooldown = useCooldown();
  const newCooldown = useCooldown();

  // Change password form
  const [pwdContact, setPwdContact] = useState('');
  const [pwdCode, setPwdCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const pwdCooldown = useCooldown();

  const onRevokedRef = useRef(onSessionRevoked);
  onRevokedRef.current = onSessionRevoked;
  const actionInFlight = useRef(false);

  function handleError(err: unknown) {
    if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
      onRevokedRef.current();
      return;
    }
    setError(errorText(err));
  }

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void fetchAuthSecurity(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setSecurity(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoading(false);
        if (
          err instanceof RequestError &&
          (err.status === 401 || err.code === 'ACCOUNT_DISABLED')
        ) {
          onRevokedRef.current();
          return;
        }
        setLoadError(errorText(err));
      });
    return () => controller.abort();
  }, [reloadTick]);

  async function sendOtp(
    contact: string,
    purpose: ChallengePurpose,
    key: string,
    startCooldown: () => void,
  ) {
    if (actionInFlight.current || busyAction) return;
    setError('');
    setNotice('');
    if (!detectContactChannel(contact)) {
      setError(loginCopy.contactInvalid);
      return;
    }
    actionInFlight.current = true;
    setBusyAction(key);
    try {
      await requestChallenge(contact, purpose);
      startCooldown();
      setNotice(loginCopy.codeSent);
    } catch (err) {
      handleError(err);
    } finally {
      actionInFlight.current = false;
      setBusyAction('');
    }
  }

  async function onAddSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (actionInFlight.current || busyAction) return;
    setError('');
    setNotice('');
    if (!detectContactChannel(addContact)) {
      setError(loginCopy.contactInvalid);
      return;
    }
    if (!addCode.trim()) {
      setError(loginCopy.codeRequired);
      return;
    }
    actionInFlight.current = true;
    setBusyAction('add');
    try {
      await submitAddBackupContact({ contact: addContact, code: addCode });
      setAddContact('');
      setAddCode('');
      setNotice(secCopy.addContactSuccess);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      actionInFlight.current = false;
      setBusyAction('');
    }
  }

  async function onReplaceSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (actionInFlight.current || busyAction) return;
    setError('');
    setNotice('');
    if (!detectContactChannel(oldContact) || !detectContactChannel(newContact)) {
      setError(loginCopy.contactInvalid);
      return;
    }
    if (!oldCode.trim() || !newCode.trim()) {
      setError(loginCopy.codeRequired);
      return;
    }
    actionInFlight.current = true;
    setBusyAction('replace');
    try {
      await submitReplaceContact({
        oldContact,
        oldCode,
        contact: newContact,
        code: newCode,
      });
      setOldContact('');
      setOldCode('');
      setNewContact('');
      setNewCode('');
      setNotice(secCopy.replaceContactSuccess);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      actionInFlight.current = false;
      setBusyAction('');
    }
  }

  async function onPasswordSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (actionInFlight.current || busyAction) return;
    setError('');
    setNotice('');
    if (!detectContactChannel(pwdContact)) {
      setError(loginCopy.contactInvalid);
      return;
    }
    if (!pwdCode.trim()) {
      setError(loginCopy.codeRequired);
      return;
    }
    if (newPassword.length < 12) {
      setError(loginCopy.passwordMinLength);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(loginCopy.passwordMismatch);
      return;
    }
    actionInFlight.current = true;
    setBusyAction('password');
    try {
      await submitPasswordChange({
        contact: pwdContact,
        code: pwdCode,
        password: newPassword,
        confirmPassword,
      });
      setPwdCode('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice(secCopy.changePasswordSuccess);
      onRevokedRef.current();
    } catch (err) {
      handleError(err);
    } finally {
      actionInFlight.current = false;
      setBusyAction('');
    }
  }

  const addChannel = detectContactChannel(addContact);
  const oldChannel = detectContactChannel(oldContact);
  const newChannel = detectContactChannel(newContact);
  const pwdChannel = detectContactChannel(pwdContact);

  return (
    <div className="security-panel">
      <div className="security-head">
        <h2>{secCopy.title}</h2>
        <button
          type="button"
          className="sec-ghost"
          disabled={loading || Boolean(busyAction)}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {secCopy.refresh}
        </button>
      </div>

      {security?.simulated && (
        <p className="sec-banner warn" role="status">
          {secCopy.simulatedBanner}
        </p>
      )}
      <p className="sec-muted">{loginCopy.purposeHint}</p>
      {error && (
        <p className="sec-banner err" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="sec-banner ok" role="status">
          {notice}
        </p>
      )}

      <section className="sec-card">
        <h3>{secCopy.contactsTitle}</h3>
        {loading ? (
          <p className="sec-muted" role="status">
            {secCopy.loading}
          </p>
        ) : loadError ? (
          <div className="sec-retry">
            <p className="sec-muted">{loadError || secCopy.loadFailed}</p>
            <button type="button" className="sec-ghost" onClick={() => setReloadTick((n) => n + 1)}>
              {COPY.login.session.retry}
            </button>
          </div>
        ) : (
          <>
            {security && security.contacts.length > 0 ? (
              <ul className="sec-contact-list">
                {security.contacts.map((item) => (
                  <li key={item.channel + ':' + item.masked}>
                    <span className="sec-pill">{secCopy.channelLabels[item.channel]}</span>
                    <strong>{item.masked}</strong>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sec-muted">{secCopy.noContacts}</p>
            )}
            {security && (
              <div className="sec-channels">
                <span>{secCopy.channelsStatusTitle}</span>
                <span className={'sec-pill ' + (security.channels.sms ? 'good' : 'muted')}>
                  {secCopy.channelLabels.SMS} ·{' '}
                  {security.channels.sms ? secCopy.channelAvailable : secCopy.channelUnavailable}
                </span>
                <span className={'sec-pill ' + (security.channels.email ? 'good' : 'muted')}>
                  {secCopy.channelLabels.EMAIL} ·{' '}
                  {security.channels.email ? secCopy.channelAvailable : secCopy.channelUnavailable}
                </span>
              </div>
            )}
          </>
        )}
      </section>

      <div className="sec-grid">
        <section className="sec-card">
          <h3>{secCopy.addContactTitle}</h3>
          <p className="sec-muted">{secCopy.addContactHint}</p>
          <form onSubmit={onAddSubmit} noValidate>
            <label className="sec-field">
              <span>{loginCopy.contactLabel}</span>
              <input
                type="text"
                autoCapitalize="none"
                spellCheck={false}
                value={addContact}
                placeholder={loginCopy.contactPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setAddContact(e.target.value)}
              />
              {addChannel && <small>{loginCopy.channelDetected[addChannel]}</small>}
            </label>
            <label className="sec-field">
              <span>{loginCopy.codeLabel}</span>
              <div className="code-input-row">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={addCode}
                  placeholder={loginCopy.codePlaceholder}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setAddCode(e.target.value)}
                />
                <button
                  type="button"
                  className="sec-ghost"
                  disabled={Boolean(busyAction) || addCooldown.seconds > 0}
                  onClick={() =>
                    void sendOtp(addContact, 'ADD_CONTACT', 'otp-add', addCooldown.start)
                  }
                >
                  {busyAction === 'otp-add'
                    ? loginCopy.sendingCode
                    : addCooldown.seconds > 0
                      ? formatCopy(loginCopy.resendWait, { seconds: addCooldown.seconds })
                      : loginCopy.sendCode}
                </button>
              </div>
            </label>
            <button type="submit" className="sec-primary" disabled={Boolean(busyAction)}>
              {busyAction === 'add' ? secCopy.submitting : secCopy.addContactSubmit}
            </button>
          </form>
        </section>

        <section className="sec-card">
          <h3>{secCopy.replaceContactTitle}</h3>
          <p className="sec-muted">{secCopy.replaceContactHint}</p>
          <form onSubmit={onReplaceSubmit} noValidate>
            <label className="sec-field">
              <span>{secCopy.oldContactLabel}</span>
              <input
                type="text"
                autoCapitalize="none"
                spellCheck={false}
                value={oldContact}
                placeholder={secCopy.oldContactPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setOldContact(e.target.value)}
              />
              {oldChannel && <small>{loginCopy.channelDetected[oldChannel]}</small>}
            </label>
            <label className="sec-field">
              <span>{secCopy.oldCodeLabel}</span>
              <div className="code-input-row">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={oldCode}
                  placeholder={loginCopy.codePlaceholder}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setOldCode(e.target.value)}
                />
                <button
                  type="button"
                  className="sec-ghost"
                  disabled={Boolean(busyAction) || oldCooldown.seconds > 0}
                  onClick={() =>
                    void sendOtp(oldContact, 'CHANGE_OLD', 'otp-old', oldCooldown.start)
                  }
                >
                  {busyAction === 'otp-old'
                    ? loginCopy.sendingCode
                    : oldCooldown.seconds > 0
                      ? formatCopy(loginCopy.resendWait, { seconds: oldCooldown.seconds })
                      : loginCopy.sendCode}
                </button>
              </div>
            </label>
            <label className="sec-field">
              <span>{secCopy.newContactLabel}</span>
              <input
                type="text"
                autoCapitalize="none"
                spellCheck={false}
                value={newContact}
                placeholder={secCopy.newContactPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setNewContact(e.target.value)}
              />
              {newChannel && <small>{loginCopy.channelDetected[newChannel]}</small>}
            </label>
            <label className="sec-field">
              <span>{secCopy.newCodeLabel}</span>
              <div className="code-input-row">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={newCode}
                  placeholder={loginCopy.codePlaceholder}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setNewCode(e.target.value)}
                />
                <button
                  type="button"
                  className="sec-ghost"
                  disabled={Boolean(busyAction) || newCooldown.seconds > 0}
                  onClick={() =>
                    void sendOtp(newContact, 'CHANGE_NEW', 'otp-new', newCooldown.start)
                  }
                >
                  {busyAction === 'otp-new'
                    ? loginCopy.sendingCode
                    : newCooldown.seconds > 0
                      ? formatCopy(loginCopy.resendWait, { seconds: newCooldown.seconds })
                      : loginCopy.sendCode}
                </button>
              </div>
            </label>
            <button type="submit" className="sec-primary" disabled={Boolean(busyAction)}>
              {busyAction === 'replace' ? secCopy.submitting : secCopy.replaceContactSubmit}
            </button>
          </form>
        </section>

        <section className="sec-card">
          <h3>{secCopy.changePasswordTitle}</h3>
          <p className="sec-muted">{secCopy.changePasswordHint}</p>
          <form onSubmit={onPasswordSubmit} noValidate>
            <label className="sec-field">
              <span>{secCopy.changePasswordContactLabel}</span>
              <input
                type="text"
                autoCapitalize="none"
                spellCheck={false}
                value={pwdContact}
                placeholder={loginCopy.contactPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setPwdContact(e.target.value)}
              />
              {pwdChannel && <small>{loginCopy.channelDetected[pwdChannel]}</small>}
            </label>
            <label className="sec-field">
              <span>{loginCopy.codeLabel}</span>
              <div className="code-input-row">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={pwdCode}
                  placeholder={loginCopy.codePlaceholder}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setPwdCode(e.target.value)}
                />
                <button
                  type="button"
                  className="sec-ghost"
                  disabled={Boolean(busyAction) || pwdCooldown.seconds > 0}
                  onClick={() =>
                    void sendOtp(pwdContact, 'CHANGE_PASSWORD', 'otp-pwd', pwdCooldown.start)
                  }
                >
                  {busyAction === 'otp-pwd'
                    ? loginCopy.sendingCode
                    : pwdCooldown.seconds > 0
                      ? formatCopy(loginCopy.resendWait, { seconds: pwdCooldown.seconds })
                      : loginCopy.sendCode}
                </button>
              </div>
            </label>
            <label className="sec-field">
              <span>{loginCopy.newPasswordLabel}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={newPassword}
                placeholder={loginCopy.newPasswordPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setNewPassword(e.target.value)}
              />
            </label>
            <label className="sec-field">
              <span>{loginCopy.confirmPasswordLabel}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                placeholder={loginCopy.confirmPasswordPlaceholder}
                disabled={Boolean(busyAction)}
                onChange={(e) => setConfirmPassword(e.target.value)}
              />
            </label>
            <button type="submit" className="sec-primary" disabled={Boolean(busyAction)}>
              {busyAction === 'password' ? secCopy.submitting : secCopy.changePasswordSubmit}
            </button>
          </form>
        </section>
      </div>
    </div>
  );
}
