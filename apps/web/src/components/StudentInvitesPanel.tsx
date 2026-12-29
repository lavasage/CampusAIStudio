import { useEffect, useRef, useState, type FormEvent } from 'react';
import { COPY } from '@campus-ai/shared';
import { errorText, RequestError } from '../adapters/http.js';
import { formatDueAt } from '../adapters/contracts.js';
import type { InviteStatus, StudentInvitationItem } from '../adapters/admission-contracts.js';
import {
  fetchStudentInvitations,
  previewStudentInvitation,
  respondStudentInvitation,
} from '../admission-actions.js';
import { clearPendingInvite, getPendingInvite } from '../invite-context.js';

const invCopy = COPY.campus.invites;
const admCopy = COPY.campus.admission;

function inviteTone(status: InviteStatus): string {
  if (status === 'OPEN' || status === 'ACCEPTED') return 'good';
  if (status === 'PENDING') return 'warn';
  return 'err';
}

export function StudentInvitesPanel({
  onExpired,
  onWorkspaceRefresh,
}: {
  onExpired: () => void;
  onWorkspaceRefresh: () => void;
}) {
  const [pendingCode, setPendingCode] = useState<string | null>(() => getPendingInvite());
  const [codeInput, setCodeInput] = useState(() => getPendingInvite() ?? '');
  const [preview, setPreview] = useState<StudentInvitationItem | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewing, setPreviewing] = useState(false);

  const [inbox, setInbox] = useState<StudentInvitationItem[]>([]);
  const [loadingInbox, setLoadingInbox] = useState(true);
  const [inboxError, setInboxError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [busyCode, setBusyCode] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  function handleError(err: unknown, setter: (msg: string) => void) {
    if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
      onExpiredRef.current();
      return;
    }
    setter(errorText(err));
  }

  // Load inbox list
  useEffect(() => {
    const controller = new AbortController();
    setLoadingInbox(true);
    setInboxError('');
    void fetchStudentInvitations(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setInbox(list);
          setLoadingInbox(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadingInbox(false);
        if (
          err instanceof RequestError &&
          (err.status === 401 || err.code === 'ACCOUNT_DISABLED')
        ) {
          onExpiredRef.current();
          return;
        }
        setInboxError(errorText(err));
      });
    return () => controller.abort();
  }, [reloadTick]);

  // Auto-preview saved invite context from ?invite= / #invite=
  useEffect(() => {
    const saved = getPendingInvite();
    setPendingCode(saved);
    if (!saved) return;
    setCodeInput(saved);
    const controller = new AbortController();
    setPreviewing(true);
    setPreviewError('');
    void previewStudentInvitation(saved, controller.signal)
      .then((item) => {
        if (!controller.signal.aborted) {
          setPreview(item);
          setPreviewing(false);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setPreviewing(false);
        if (
          err instanceof RequestError &&
          (err.status === 401 || err.code === 'ACCOUNT_DISABLED')
        ) {
          onExpiredRef.current();
          return;
        }
        setPreviewError(errorText(err));
      });
    return () => controller.abort();
  }, []);

  async function handlePreviewSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (previewing || busyCode) return;
    setError('');
    setNotice('');
    setPreviewError('');
    const code = codeInput.trim();
    if (!code) {
      setPreviewError(invCopy.codeRequired);
      return;
    }
    setPreviewing(true);
    try {
      const item = await previewStudentInvitation(code);
      setPreview(item);
    } catch (err) {
      setPreview(null);
      handleError(err, setPreviewError);
    } finally {
      setPreviewing(false);
    }
  }

  async function handleRespond(code: string, accept: boolean) {
    if (busyCode) return;
    setError('');
    setNotice('');
    setBusyCode(code);
    try {
      const result = await respondStudentInvitation({ code, accept });
      if (pendingCode && pendingCode.toLowerCase() === code.toLowerCase()) {
        clearPendingInvite();
        setPendingCode(null);
      }
      if (preview && preview.code === code) {
        setPreview({ ...preview, status: result.status });
      }
      setNotice(
        result.status === 'ACCEPTED'
          ? invCopy.acceptedNotice
          : result.status === 'PENDING'
            ? invCopy.pendingNotice
            : invCopy.rejectedNotice,
      );
      setReloadTick((n) => n + 1);
      if (result.status === 'ACCEPTED') {
        onWorkspaceRefresh();
      }
    } catch (err) {
      handleError(err, setError);
    } finally {
      setBusyCode('');
    }
  }

  function dismissPending() {
    clearPendingInvite();
    setPendingCode(null);
    setPreviewError('');
  }

  const openInboxCount = inbox.filter((item) => item.status === 'OPEN').length;

  return (
    <div className="panel-stack" data-panel="student-invites">
      <div className="security-head">
        <p className="sec-muted">{invCopy.subtitle}</p>
        <button
          type="button"
          className="sec-ghost"
          disabled={loadingInbox || Boolean(busyCode)}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {COPY.campus.refresh}
        </button>
      </div>

      {pendingCode && (
        <div className="sec-banner info" role="status">
          <strong>{invCopy.autoInviteBanner}</strong>
          <div className="panel-actions">
            <button type="button" className="sec-ghost" onClick={dismissPending}>
              {invCopy.dismissPending}
            </button>
          </div>
        </div>
      )}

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
        <h3>{invCopy.codeInputTitle}</h3>
        <form onSubmit={handlePreviewSubmit} noValidate>
          <label className="sec-field">
            <span>{invCopy.codeLabel}</span>
            <div className="code-input-row">
              <input
                type="text"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={128}
                value={codeInput}
                placeholder={invCopy.codePlaceholder}
                disabled={previewing || Boolean(busyCode)}
                onChange={(e) => setCodeInput(e.target.value)}
              />
              <button
                type="submit"
                className="sec-primary"
                disabled={previewing || Boolean(busyCode)}
              >
                {previewing ? invCopy.previewing : invCopy.previewBtn}
              </button>
            </div>
          </label>
        </form>
        {previewError && (
          <p className="sec-banner err" role="alert">
            {previewError}
          </p>
        )}

        {preview && (
          <article className="panel-item invite-preview-box">
            <div className="panel-item-head">
              <div className="panel-item-title">
                <strong>{preview.name}</strong>
                <span className="sec-pill">
                  {preview.type === 'COURSE' ? COPY.campus.course : COPY.campus.project}
                </span>
              </div>
              <span className={'sec-pill ' + inviteTone(preview.status)}>
                {admCopy.statuses[preview.status]}
              </span>
            </div>
            <dl className="gate-summary">
              <div>
                <dt>{invCopy.ownerLabel}</dt>
                <dd>{preview.ownerName || COPY.campus.absent}</dd>
              </div>
              <div>
                <dt>{invCopy.modeLabel}</dt>
                <dd>{admCopy.modes[preview.mode]}</dd>
              </div>
              <div>
                <dt>{invCopy.quotaRuleLabel}</dt>
                <dd>{invCopy.quotaRules[preview.quotaRule]}</dd>
              </div>
              <div>
                <dt>{invCopy.expiresLabel}</dt>
                <dd>{formatDueAt(preview.expiresAt)}</dd>
              </div>
              {preview.identity && (
                <div>
                  <dt>{invCopy.identityLabel}</dt>
                  <dd>{preview.identity}</dd>
                </div>
              )}
              {preview.description && (
                <div>
                  <dt>{invCopy.descriptionLabel}</dt>
                  <dd>{preview.description}</dd>
                </div>
              )}
            </dl>
            {preview.status === 'OPEN' && (
              <div className="panel-actions">
                <button
                  type="button"
                  className="sec-primary"
                  disabled={Boolean(busyCode)}
                  onClick={() => void handleRespond(preview.code, true)}
                >
                  {invCopy.accept}
                </button>
                <button
                  type="button"
                  className="sec-ghost danger-outline"
                  disabled={Boolean(busyCode)}
                  onClick={() => void handleRespond(preview.code, false)}
                >
                  {invCopy.reject}
                </button>
              </div>
            )}
          </article>
        )}
      </section>

      <section className="sec-card">
        <h3>
          {invCopy.inboxTitle} ({inbox.length})
        </h3>
        {openInboxCount > 0 && <p className="sec-muted">{invCopy.openInvitesHint}</p>}
        {loadingInbox ? (
          <p className="sec-muted" role="status">
            {invCopy.loading}
          </p>
        ) : inboxError ? (
          <div className="sec-retry">
            <p className="sec-muted">{inboxError || invCopy.loadFailed}</p>
            <button type="button" className="sec-ghost" onClick={() => setReloadTick((n) => n + 1)}>
              {COPY.login.session.retry}
            </button>
          </div>
        ) : inbox.length === 0 ? (
          <p className="sec-muted">{invCopy.inboxEmpty}</p>
        ) : (
          <div className="panel-list">
            {inbox.map((item) => (
              <article key={item.id} className="panel-item">
                <div className="panel-item-head">
                  <div className="panel-item-title">
                    <strong>{item.name}</strong>
                    <span className="sec-pill">
                      {item.type === 'COURSE' ? COPY.campus.course : COPY.campus.project}
                    </span>
                  </div>
                  <span className={'sec-pill ' + inviteTone(item.status)}>
                    {admCopy.statuses[item.status]}
                  </span>
                </div>
                <div className="panel-meta-line">
                  <span>
                    {invCopy.ownerLabel}: {item.ownerName || COPY.campus.absent}
                  </span>
                  <span>
                    {invCopy.quotaRuleLabel}: {invCopy.quotaRules[item.quotaRule]}
                  </span>
                  <span>
                    {invCopy.expiresLabel}: {formatDueAt(item.expiresAt)}
                  </span>
                </div>
                {item.identity && (
                  <p className="sec-muted">
                    {invCopy.identityLabel}: {item.identity}
                  </p>
                )}
                {item.description && <p className="sec-muted">{item.description}</p>}
                {item.status === 'OPEN' && (
                  <div className="panel-actions">
                    <button
                      type="button"
                      className="sec-primary"
                      disabled={Boolean(busyCode)}
                      onClick={() => void handleRespond(item.code, true)}
                    >
                      {invCopy.accept}
                    </button>
                    <button
                      type="button"
                      className="sec-ghost danger-outline"
                      disabled={Boolean(busyCode)}
                      onClick={() => void handleRespond(item.code, false)}
                    >
                      {invCopy.reject}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
