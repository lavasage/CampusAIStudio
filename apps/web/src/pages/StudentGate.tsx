import { useEffect, useRef, useState, type FormEvent } from 'react';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import type { BrandConfig } from '../brand.js';
import { sanitizePublicIdentifier, type StudentIdentityView } from '../adapters/auth-contracts.js';
import { formatDueAt } from '../adapters/contracts.js';
import { isValidGuestName, type StudentInvitationItem } from '../adapters/admission-contracts.js';
import { errorText, RequestError } from '../adapters/http.js';
import { fetchStudentProjectOffers, respondStudentInvitation } from '../admission-actions.js';
import { submitStudentIdentity } from '../auth-actions.js';
import { getPendingInvite } from '../invite-context.js';
import { AccountSecurityPanel } from '../components/AccountSecurityPanel.js';
import { Icon } from '../components/Icon.js';
import './student-gate.css';

const gateCopy = COPY.campus.studentGate;
const invCopy = COPY.campus.invites;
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
  const [studentNumber, setStudentNumber] = useState(
    sanitizePublicIdentifier(identity.studentNumber),
  );
  const [name, setName] = useState(identity.name ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // External project offers bound to current student's phone
  const [offers, setOffers] = useState<StudentInvitationItem[]>([]);
  const [offerNames, setOfferNames] = useState<Record<string, string>>({});
  const [offerBusyCode, setOfferBusyCode] = useState('');
  const [offerNotice, setOfferNotice] = useState('');
  const [offerError, setOfferError] = useState('');
  const [offerReloadTick, setOfferReloadTick] = useState(0);

  const offerInFlight = useRef(false);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  const pendingInvite = getPendingInvite();
  const safeStudentNumber = sanitizePublicIdentifier(identity.studentNumber);

  useEffect(() => {
    if (safeStudentNumber && !studentNumber) setStudentNumber(safeStudentNumber);
    if (identity.name && !name) setName(identity.name);
  }, [safeStudentNumber, identity.name, studentNumber, name]);

  useEffect(() => {
    const controller = new AbortController();
    void fetchStudentProjectOffers(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setOffers(list.filter((item) => item.status === 'OPEN'));
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (
          err instanceof RequestError &&
          (err.status === 401 || err.code === 'ACCOUNT_DISABLED')
        ) {
          onExpiredRef.current();
          return;
        }
        setOffers([]);
      });
    return () => controller.abort();
  }, [identity.status, offerReloadTick]);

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

  async function handleOfferRespond(offer: StudentInvitationItem, accept: boolean) {
    if (offerInFlight.current || offerBusyCode) return;
    setOfferError('');
    setOfferNotice('');
    const guestNameValue = (offerNames[offer.code] ?? '').trim();
    if (accept && !isValidGuestName(guestNameValue)) {
      setOfferError(gateCopy.projectOfferNameInvalid);
      return;
    }
    offerInFlight.current = true;
    setOfferBusyCode(offer.code);
    try {
      const res = await respondStudentInvitation(
        accept
          ? { code: offer.code, accept: true, name: guestNameValue }
          : { code: offer.code, accept: false },
      );
      if (accept && res.status === 'ACCEPTED') {
        setOfferNotice(gateCopy.projectOfferAccepted);
        onRefreshIdentity();
        return;
      }
      setOfferNotice(gateCopy.projectOfferRejected);
      setOfferReloadTick((n) => n + 1);
    } catch (err) {
      if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
        onExpiredRef.current();
        return;
      }
      setOfferError(errorText(err));
    } finally {
      offerInFlight.current = false;
      setOfferBusyCode('');
    }
  }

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
            onClick={() => {
              setOfferReloadTick((n) => n + 1);
              onRefreshIdentity();
            }}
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

        {(offers.length > 0 || offerNotice || offerError) && (
          <section className="sec-card" data-panel="project-offers">
            <div className="gate-card-head">
              <div>
                <h2>{gateCopy.projectOffersTitle}</h2>
                <p className="sec-muted">{gateCopy.projectOffersSubtitle}</p>
              </div>
              <span className="sec-pill good">{COPY.campus.project}</span>
            </div>
            {offerError && (
              <p className="sec-banner err" role="alert">
                {offerError}
              </p>
            )}
            {offerNotice && (
              <p className="sec-banner ok" role="status">
                {offerNotice}
              </p>
            )}
            {offers.length > 0 && (
              <div className="panel-list">
                {offers.map((offer) => (
                  <article key={offer.id} className="panel-item">
                    <div className="panel-item-head">
                      <div className="panel-item-title">
                        <strong>{offer.name}</strong>
                        <span className="sec-pill">{COPY.campus.project}</span>
                      </div>
                      <span className="sec-pill good">{COPY.campus.admission.statuses.OPEN}</span>
                    </div>
                    <dl className="gate-summary">
                      <div>
                        <dt>{invCopy.ownerLabel}</dt>
                        <dd>{offer.ownerName || COPY.campus.absent}</dd>
                      </div>
                      <div>
                        <dt>{invCopy.quotaRuleLabel}</dt>
                        <dd>{invCopy.quotaRules[offer.quotaRule]}</dd>
                      </div>
                      <div>
                        <dt>{invCopy.expiresLabel}</dt>
                        <dd>{formatDueAt(offer.expiresAt)}</dd>
                      </div>
                      {offer.identity && (
                        <div>
                          <dt>{invCopy.identityLabel}</dt>
                          <dd>{offer.identity}</dd>
                        </div>
                      )}
                      {offer.description && (
                        <div>
                          <dt>{invCopy.descriptionLabel}</dt>
                          <dd>{offer.description}</dd>
                        </div>
                      )}
                    </dl>
                    <div className="panel-inline-form">
                      <label className="sec-field">
                        <span>{gateCopy.projectOfferNameLabel}</span>
                        <input
                          type="text"
                          maxLength={25}
                          value={offerNames[offer.code] ?? ''}
                          placeholder={gateCopy.projectOfferNamePlaceholder}
                          disabled={Boolean(offerBusyCode)}
                          onChange={(e) => {
                            setOfferNames((prev) => ({ ...prev, [offer.code]: e.target.value }));
                            if (offerError) setOfferError('');
                          }}
                        />
                      </label>
                      <div className="panel-actions">
                        <button
                          type="button"
                          className="sec-primary"
                          disabled={Boolean(offerBusyCode)}
                          onClick={() => void handleOfferRespond(offer, true)}
                        >
                          {gateCopy.projectOfferAccept}
                        </button>
                        <button
                          type="button"
                          className="sec-ghost danger-outline"
                          disabled={Boolean(offerBusyCode)}
                          onClick={() => void handleOfferRespond(offer, false)}
                        >
                          {gateCopy.projectOfferReject}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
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

            {(safeStudentNumber || identity.name || identity.reason) && (
              <dl className="gate-summary">
                <div>
                  <dt>{gateCopy.statusLabel}</dt>
                  <dd>{gateCopy.statuses[identity.status]}</dd>
                </div>
                {safeStudentNumber && (
                  <div>
                    <dt>{gateCopy.studentNumberLabel}</dt>
                    <dd>{safeStudentNumber}</dd>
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
