import { useEffect, useState, type FormEvent } from 'react';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import type { BrandConfig } from '../brand.js';
import { sanitizePublicIdentifier, type StudentIdentityView } from '../adapters/auth-contracts.js';
import { errorText, RequestError } from '../adapters/http.js';
import { submitStudentIdentity } from '../auth-actions.js';
import { getPendingInvite } from '../invite-context.js';
import { AccountSecurityPanel } from '../components/AccountSecurityPanel.js';
import { Icon } from '../components/Icon.js';
import './student-gate.css';

const gateCopy = COPY.campus.studentGate;
const STUDENT_NUMBER_RE = /^[A-Za-z0-9_-]{2,24}$/;

export function StudentGate({
  user,
  brand,
  defaultLogo,
  identity,
  refreshing,
  themeNext,
  onToggleTheme,
  onRefreshIdentity,
  onIdentityUpdated,
  onLogout,
  onExpired,
}: {
  user: SessionUser;
  brand: BrandConfig;
  defaultLogo: string;
  identity: StudentIdentityView;
  refreshing: boolean;
  themeNext: 'light' | 'dark';
  onToggleTheme: () => void;
  onRefreshIdentity: () => void;
  onIdentityUpdated: (next: StudentIdentityView) => void;
  onLogout: () => void;
  onExpired: () => void;
}) {
  const [tab, setTab] = useState<'identity' | 'security'>('identity');
  const [studentNumber, setStudentNumber] = useState(identity.studentNumber ?? '');
  const [name, setName] = useState(identity.name ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const pendingInvite = getPendingInvite();

  useEffect(() => {
    if (identity.studentNumber && !studentNumber) setStudentNumber(identity.studentNumber);
    if (identity.name && !name) setName(identity.name);
  }, [identity.studentNumber, identity.name, studentNumber, name]);

  const canEdit =
    identity.status === 'UNBOUND' ||
    identity.status === 'REJECTED' ||
    identity.status === 'CONFLICT';

  const statusTone =
    identity.status === 'PENDING'
      ? 'warn'
      : identity.status === 'REJECTED' || identity.status === 'CONFLICT'
        ? 'err'
        : 'neutral';

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;
    setError('');
    const num = studentNumber.trim();
    const realName = name.trim();
    if (!STUDENT_NUMBER_RE.test(num)) {
      setError(gateCopy.studentNumberInvalid);
      return;
    }
    if (!realName || realName.length > 25) {
      setError(gateCopy.nameInvalid);
      return;
    }
    setSubmitting(true);
    try {
      const next = await submitStudentIdentity({ studentNumber: num, name: realName });
      onIdentityUpdated(next);
    } catch (err) {
      if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
        onExpired();
        return;
      }
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="student-gate">
      <header className="gate-bar">
        <div className="gate-brand">
          {brand.logoUrl ? (
            <img
              className="gate-logo"
              src={brand.logoUrl}
              alt={brand.schoolName || user.tenantName}
              height="30"
            />
          ) : (
            <span className="brand-emblem" aria-hidden="true" data-default-logo={defaultLogo}>
              <i />
              <i />
              <i />
            </span>
          )}
          <div className="gate-brand-text">
            <strong>{brand.schoolName || user.tenantName}</strong>
            <span>{brand.productName || COPY.brand.product}</span>
          </div>
        </div>
        <div className="gate-tools">
          <span className="gate-user" role="status">
            {user.displayName || sanitizePublicIdentifier(user.account) || COPY.roles[user.role]}
          </span>
          <button
            type="button"
            className="sec-ghost"
            disabled={refreshing}
            onClick={onRefreshIdentity}
          >
            {COPY.campus.refresh}
          </button>
          <button
            type="button"
            className="sec-ghost"
            aria-label={COPY.theme[themeNext].switchLabel}
            onClick={onToggleTheme}
          >
            <Icon name={themeNext === 'light' ? 'sun' : 'moon'} />
            <span>{COPY.theme[themeNext].label}</span>
          </button>
          <button type="button" className="sec-ghost" onClick={onLogout}>
            {COPY.login.session.logout}
          </button>
        </div>
      </header>

      <main className="gate-main">
        {pendingInvite && (
          <div className="sec-banner info" role="status">
            <strong>{gateCopy.pendingInviteTitle}</strong>
            <span>{formatCopy(gateCopy.pendingInviteCode, { code: pendingInvite })}</span>
            <small>{gateCopy.pendingInviteHint}</small>
          </div>
        )}

        <nav className="gate-tabs" aria-label={gateCopy.title}>
          <button
            type="button"
            className={tab === 'identity' ? 'on' : ''}
            aria-current={tab === 'identity' ? 'page' : undefined}
            onClick={() => setTab('identity')}
          >
            {gateCopy.tabIdentity}
          </button>
          <button
            type="button"
            className={tab === 'security' ? 'on' : ''}
            aria-current={tab === 'security' ? 'page' : undefined}
            onClick={() => setTab('security')}
          >
            {gateCopy.tabSecurity}
          </button>
        </nav>

        {tab === 'identity' ? (
          <section className="sec-card gate-card">
            <div className="gate-card-head">
              <div>
                <h1>{gateCopy.title}</h1>
                <p className="sec-muted">{gateCopy.subtitle}</p>
              </div>
              <span className={'sec-pill ' + statusTone}>{gateCopy.statuses[identity.status]}</span>
            </div>

            <p className={'sec-banner ' + (statusTone === 'neutral' ? 'info' : statusTone)}>
              {gateCopy.statusDescriptions[identity.status]}
            </p>

            {(identity.studentNumber || identity.name || identity.reason) && (
              <dl className="gate-summary">
                <div>
                  <dt>{gateCopy.statusLabel}</dt>
                  <dd>{gateCopy.statuses[identity.status]}</dd>
                </div>
                {identity.studentNumber && (
                  <div>
                    <dt>{gateCopy.studentNumberLabel}</dt>
                    <dd>{identity.studentNumber}</dd>
                  </div>
                )}
                {identity.name && (
                  <div>
                    <dt>{gateCopy.nameLabel}</dt>
                    <dd>{identity.name}</dd>
                  </div>
                )}
                {identity.reason && (
                  <div>
                    <dt>{gateCopy.reasonLabel}</dt>
                    <dd>{identity.reason}</dd>
                  </div>
                )}
              </dl>
            )}

            {canEdit && (
              <form className="gate-form" onSubmit={handleSubmit} noValidate>
                <label className="sec-field">
                  <span>{gateCopy.studentNumberLabel}</span>
                  <input
                    id="studentNumber"
                    name="studentNumber"
                    type="text"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    maxLength={24}
                    value={studentNumber}
                    placeholder={gateCopy.studentNumberPlaceholder}
                    disabled={submitting}
                    onChange={(e) => setStudentNumber(e.target.value)}
                  />
                </label>
                <label className="sec-field">
                  <span>{gateCopy.nameLabel}</span>
                  <input
                    id="studentName"
                    name="name"
                    type="text"
                    required
                    maxLength={25}
                    value={name}
                    placeholder={gateCopy.namePlaceholder}
                    disabled={submitting}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                {error && (
                  <p className="sec-banner err" role="alert">
                    {error}
                  </p>
                )}
                <div className="gate-actions">
                  <button type="submit" className="sec-primary" disabled={submitting}>
                    {submitting
                      ? gateCopy.submittingIdentity
                      : identity.status === 'UNBOUND'
                        ? gateCopy.submitIdentity
                        : gateCopy.resubmitIdentity}
                  </button>
                  <button
                    type="button"
                    className="sec-ghost"
                    disabled={refreshing}
                    onClick={onRefreshIdentity}
                  >
                    {gateCopy.refreshStatus}
                  </button>
                </div>
              </form>
            )}

            {!canEdit && (
              <div className="gate-actions">
                <button
                  type="button"
                  className="sec-primary"
                  disabled={refreshing}
                  onClick={onRefreshIdentity}
                >
                  {gateCopy.refreshStatus}
                </button>
              </div>
            )}
          </section>
        ) : (
          <AccountSecurityPanel onSessionRevoked={onExpired} />
        )}
      </main>
    </div>
  );
}
