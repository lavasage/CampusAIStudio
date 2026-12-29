import { useEffect, useRef, useState, type FormEvent } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { COPY, formatCopy } from '@campus-ai/shared';
import { errorText, RequestError } from '../adapters/http.js';
import { formatDueAt, fromDatetimeLocalValue } from '../adapters/contracts.js';
import { detectContactChannel, sanitizePublicIdentifier } from '../adapters/auth-contracts.js';
import {
  COURSE_INVITE_MODES,
  buildInviteLink,
  defaultInviteExpiryLocal,
  type CourseInviteMode,
  type InviteStatus,
  type RosterAdmissionStatus,
  type SpaceAdmissionView,
} from '../adapters/admission-contracts.js';
import {
  createSpaceInvitation,
  decideSpaceJoinRequest,
  fetchSpaceAdmission,
  restoreSpaceMember,
  revokeSpaceInvitation,
} from '../admission-actions.js';

const admCopy = COPY.campus.admission;

function rosterTone(status: RosterAdmissionStatus): string {
  if (status === 'JOINED') return 'good';
  if (status === 'PENDING' || status === 'UNBOUND' || status === 'UNREGISTERED') return 'warn';
  return 'err';
}

function inviteTone(status: InviteStatus): string {
  if (status === 'OPEN' || status === 'ACCEPTED') return 'good';
  if (status === 'PENDING') return 'warn';
  return 'err';
}

export function TeacherAdmissionPanel({
  spaceId,
  spaceType,
  spaceStatus,
  onExpired,
  onWorkspaceRefresh,
}: {
  spaceId: string;
  spaceType: 'COURSE' | 'PROJECT';
  spaceStatus: 'ACTIVE' | 'ARCHIVED';
  onExpired: () => void;
  onWorkspaceRefresh: () => void;
}) {
  const isCourse = spaceType === 'COURSE';
  const isActive = spaceStatus === 'ACTIVE';

  const [data, setData] = useState<SpaceAdmissionView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Restore exited member inline confirmation state
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);
  const [restoreReason, setRestoreReason] = useState('');

  // Invitation form state
  const [courseMode, setCourseMode] = useState<CourseInviteMode>('ROSTER');
  const [expiresAtLocal, setExpiresAtLocal] = useState(() => defaultInviteExpiryLocal(7));
  const [memberLimit, setMemberLimit] = useState('');
  const [targetMode, setTargetMode] = useState<'campus' | 'phone'>('campus');
  const [targetId, setTargetId] = useState('');
  const [targetPhone, setTargetPhone] = useState('');
  const [identityText, setIdentityText] = useState('');
  const [description, setDescription] = useState('');
  const [latestCode, setLatestCode] = useState('');

  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  function handleError(err: unknown) {
    if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
      onExpiredRef.current();
      return;
    }
    setError(errorText(err));
  }

  useEffect(() => {
    setLatestCode('');
    setRestoreTarget(null);
    setRestoreReason('');
    setTargetId('');
    setTargetPhone('');
    setNotice('');
    setError('');
  }, [spaceId]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void fetchSpaceAdmission(spaceId, controller.signal)
      .then((view) => {
        if (!controller.signal.aborted) {
          setData(view);
          if (!isCourse && view.candidates.length === 0) {
            setTargetMode('phone');
          }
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
          onExpiredRef.current();
          return;
        }
        setLoadError(errorText(err));
      });
    return () => controller.abort();
  }, [spaceId, reloadTick]);

  async function copyText(text: string, okMessage: string) {
    setError('');
    setNotice('');
    try {
      if (!navigator.clipboard?.writeText) throw new Error('NO_CLIPBOARD');
      await navigator.clipboard.writeText(text);
      setNotice(okMessage);
    } catch {
      setError(admCopy.copyFailed);
    }
  }

  async function handleRestore(studentNumber: string) {
    if (busy) return;
    setError('');
    setNotice('');
    const reason = restoreReason.trim();
    if (!reason) {
      setError(admCopy.restoreReasonRequired);
      return;
    }
    setBusy('restore:' + studentNumber);
    try {
      await restoreSpaceMember(spaceId, { studentNumber, reason });
      setRestoreTarget(null);
      setRestoreReason('');
      setNotice(admCopy.restoreSuccess);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleCreateInvitation(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !isActive) return;
    setError('');
    setNotice('');

    let expiresAtIso: string | null = null;
    try {
      expiresAtIso = fromDatetimeLocalValue(expiresAtLocal);
    } catch {
      expiresAtIso = null;
    }
    if (!expiresAtIso) {
      setError(admCopy.expiresInvalid);
      return;
    }

    let parsedLimit: number | undefined;
    if (isCourse && memberLimit.trim()) {
      const n = Number(memberLimit.trim());
      if (!Number.isInteger(n) || n < 1) {
        setError(admCopy.memberLimitInvalid);
        return;
      }
      parsedLimit = n;
    }

    if (!isCourse) {
      if (targetMode === 'campus') {
        if (!targetId) {
          setError(admCopy.candidateRequired);
          return;
        }
      } else if (detectContactChannel(targetPhone) !== 'SMS') {
        setError(admCopy.targetPhoneInvalid);
        return;
      }
    }

    setBusy('create-invite');
    try {
      const desc = description.trim();
      const ident = identityText.trim();
      const created = await createSpaceInvitation(spaceId, {
        mode: isCourse ? courseMode : 'TARGET',
        expiresAt: expiresAtIso,
        ...(parsedLimit !== undefined ? { memberLimit: parsedLimit } : {}),
        ...(!isCourse && targetMode === 'campus' ? { targetId } : {}),
        ...(!isCourse && targetMode === 'phone' ? { phone: targetPhone } : {}),
        ...(desc ? { description: desc } : {}),
        ...(!isCourse && ident ? { identity: ident } : {}),
      });
      if (isCourse) {
        setLatestCode(created.code);
      } else {
        setTargetId('');
        setTargetPhone('');
        setIdentityText('');
        setDescription('');
      }
      setNotice(admCopy.createdNotice);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleRevoke(invitationId: string) {
    if (busy) return;
    setError('');
    setNotice('');
    setBusy('revoke:' + invitationId);
    try {
      await revokeSpaceInvitation(spaceId, invitationId);
      setNotice(admCopy.revokedNotice);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleRequestDecision(requestId: string, approve: boolean) {
    if (busy) return;
    setError('');
    setNotice('');
    setBusy('req:' + requestId);
    try {
      await decideSpaceJoinRequest(spaceId, requestId, approve);
      setNotice(approve ? admCopy.requestApproved : admCopy.requestRejected);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  const hasOpenCourseInvite = Boolean(
    isCourse && data?.invitations.some((inv) => inv.status === 'OPEN' && inv.mode !== 'TARGET'),
  );

  return (
    <div className="panel-stack space-subpanel" data-panel="teacher-admission">
      <div className="security-head">
        <h2>{isCourse ? admCopy.title : admCopy.projectTitle}</h2>
        <button
          type="button"
          className="sec-ghost"
          disabled={loading || Boolean(busy)}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {COPY.campus.refresh}
        </button>
      </div>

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

      {loading ? (
        <section className="sec-card">
          <p className="sec-muted" role="status">
            {admCopy.loading}
          </p>
        </section>
      ) : loadError ? (
        <section className="sec-card">
          <div className="sec-retry">
            <p className="sec-muted">{loadError || admCopy.loadFailed}</p>
            <button type="button" className="sec-ghost" onClick={() => setReloadTick((n) => n + 1)}>
              {COPY.login.session.retry}
            </button>
          </div>
        </section>
      ) : data ? (
        <>
          <section className="sec-card">
            <h3>
              {admCopy.invitationsTitle} ({data.invitations.length})
            </h3>
            {isActive && (
              <form className="panel-form" onSubmit={handleCreateInvitation} noValidate>
                <p className="sec-muted">
                  {isCourse ? admCopy.courseCreateHint : admCopy.projectCreateHint}
                </p>
                {isCourse ? (
                  <div className="panel-form-grid">
                    <label className="sec-field">
                      <span>{admCopy.modeLabel}</span>
                      <select
                        value={courseMode}
                        disabled={Boolean(busy)}
                        onChange={(e) => setCourseMode(e.target.value as CourseInviteMode)}
                      >
                        {COURSE_INVITE_MODES.map((m) => (
                          <option key={m} value={m}>
                            {admCopy.modes[m]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="sec-field">
                      <span>{admCopy.expiresAtLabel}</span>
                      <input
                        type="datetime-local"
                        value={expiresAtLocal}
                        disabled={Boolean(busy)}
                        onChange={(e) => setExpiresAtLocal(e.target.value)}
                      />
                    </label>
                    <label className="sec-field">
                      <span>{admCopy.memberLimitLabel}</span>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={memberLimit}
                        placeholder={admCopy.memberLimitPlaceholder}
                        disabled={Boolean(busy)}
                        onChange={(e) => setMemberLimit(e.target.value)}
                      />
                    </label>
                    <label className="sec-field">
                      <span>{admCopy.descriptionLabel}</span>
                      <input
                        type="text"
                        maxLength={500}
                        value={description}
                        placeholder={admCopy.descriptionPlaceholder}
                        disabled={Boolean(busy)}
                        onChange={(e) => setDescription(e.target.value)}
                      />
                    </label>
                  </div>
                ) : (
                  <>
                    <div className="panel-filter-row" role="group" aria-label={admCopy.targetLabel}>
                      <button
                        type="button"
                        className={targetMode === 'campus' ? 'sec-primary' : 'sec-ghost'}
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setTargetMode('campus');
                          setTargetPhone('');
                          setError('');
                        }}
                      >
                        {admCopy.targetModeCampus} ({data.candidates.length})
                      </button>
                      <button
                        type="button"
                        className={targetMode === 'phone' ? 'sec-primary' : 'sec-ghost'}
                        disabled={Boolean(busy)}
                        onClick={() => {
                          setTargetMode('phone');
                          setTargetId('');
                          setError('');
                        }}
                      >
                        {admCopy.targetModePhone}
                      </button>
                    </div>
                    {targetMode === 'campus' && data.candidates.length === 0 ? (
                      <p className="sec-muted">{admCopy.noCandidates}</p>
                    ) : (
                      <div className="panel-form-grid">
                        {targetMode === 'campus' ? (
                          <label className="sec-field">
                            <span>{admCopy.candidateLabel}</span>
                            <select
                              value={targetId}
                              disabled={Boolean(busy)}
                              onChange={(e) => setTargetId(e.target.value)}
                            >
                              <option value="">{admCopy.candidatePlaceholder}</option>
                              {data.candidates.map((cand) => (
                                <option key={cand.id} value={cand.id}>
                                  {cand.name} ({sanitizePublicIdentifier(cand.studentNumber, '-')})
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : (
                          <label className="sec-field">
                            <span>{admCopy.targetPhoneLabel}</span>
                            <input
                              type="tel"
                              inputMode="tel"
                              maxLength={32}
                              value={targetPhone}
                              placeholder={admCopy.targetPhonePlaceholder}
                              disabled={Boolean(busy)}
                              onChange={(e) => setTargetPhone(e.target.value)}
                            />
                            <small>{admCopy.targetPhoneHint}</small>
                          </label>
                        )}
                        <label className="sec-field">
                          <span>{admCopy.expiresAtLabel}</span>
                          <input
                            type="datetime-local"
                            value={expiresAtLocal}
                            disabled={Boolean(busy)}
                            onChange={(e) => setExpiresAtLocal(e.target.value)}
                          />
                        </label>
                        <label className="sec-field">
                          <span>{admCopy.identityLabel}</span>
                          <input
                            type="text"
                            maxLength={80}
                            value={identityText}
                            placeholder={admCopy.identityPlaceholder}
                            disabled={Boolean(busy)}
                            onChange={(e) => setIdentityText(e.target.value)}
                          />
                        </label>
                        <label className="sec-field">
                          <span>{admCopy.descriptionLabel}</span>
                          <input
                            type="text"
                            maxLength={600}
                            value={description}
                            placeholder={admCopy.descriptionPlaceholder}
                            disabled={Boolean(busy)}
                            onChange={(e) => setDescription(e.target.value)}
                          />
                        </label>
                      </div>
                    )}
                  </>
                )}

                {(isCourse || targetMode === 'phone' || data.candidates.length > 0) && (
                  <div className="panel-actions">
                    <button type="submit" className="sec-primary" disabled={Boolean(busy)}>
                      {isCourse
                        ? hasOpenCourseInvite
                          ? admCopy.regenerateCourseInvite
                          : admCopy.createCourseInvite
                        : admCopy.createTargetInvite}
                    </button>
                  </div>
                )}
              </form>
            )}

            {isCourse &&
              latestCode &&
              !data.invitations.some(
                (inv) => inv.status === 'OPEN' && inv.code?.trim() === latestCode,
              ) && (
                <div className="invite-qr-card" role="status">
                  <div className="invite-qr-meta">
                    <strong>{admCopy.codeLabel}</strong>
                    <code className="invite-code-box">{latestCode}</code>
                    <div className="panel-actions">
                      <button
                        type="button"
                        className="sec-ghost"
                        onClick={() => void copyText(latestCode, admCopy.copiedCode)}
                      >
                        {admCopy.copyCode}
                      </button>
                      <button
                        type="button"
                        className="sec-ghost"
                        onClick={() =>
                          void copyText(buildInviteLink(latestCode), admCopy.copiedLink)
                        }
                      >
                        {admCopy.copyLink}
                      </button>
                    </div>
                  </div>
                  <div className="invite-qr-box">
                    <QRCodeSVG
                      value={buildInviteLink(latestCode)}
                      size={148}
                      level="M"
                      marginSize={2}
                      bgColor="#ffffff"
                      fgColor="#111111"
                    />
                    <small>{admCopy.qrCaption}</small>
                  </div>
                </div>
              )}

            {data.invitations.length === 0 ? (
              <p className="sec-muted">{admCopy.invitationsEmpty}</p>
            ) : (
              <div className="panel-list">
                {data.invitations.map((inv) => {
                  const code = inv.code?.trim() ?? '';
                  const showCourseQr = isCourse && inv.status === 'OPEN' && Boolean(code);
                  return (
                    <article key={inv.id} className="panel-item">
                      <div className="panel-item-head">
                        <div className="panel-item-title">
                          <strong>{admCopy.modes[inv.mode]}</strong>
                          {inv.targetName && (
                            <span className="sec-muted">
                              {admCopy.targetLabel}: {inv.targetName}
                            </span>
                          )}
                          {inv.memberLimit != null && (
                            <span className="sec-pill">
                              {formatCopy(admCopy.limitTag, { limit: inv.memberLimit })}
                            </span>
                          )}
                        </div>
                        <span className={'sec-pill ' + inviteTone(inv.status)}>
                          {admCopy.statuses[inv.status]}
                        </span>
                      </div>

                      <div className="panel-meta-line">
                        <span>
                          {admCopy.expiresAtLabel}: {formatDueAt(inv.expiresAt)}
                        </span>
                        {inv.identity && (
                          <span>
                            {admCopy.identityLabel}: {inv.identity}
                          </span>
                        )}
                      </div>
                      {inv.description && <p className="sec-muted">{inv.description}</p>}

                      {showCourseQr && (
                        <div className="invite-qr-card">
                          <div className="invite-qr-meta">
                            <span>{admCopy.codeLabel}</span>
                            <code className="invite-code-box">{code}</code>
                            <div className="panel-actions">
                              <button
                                type="button"
                                className="sec-ghost"
                                onClick={() => void copyText(code, admCopy.copiedCode)}
                              >
                                {admCopy.copyCode}
                              </button>
                              <button
                                type="button"
                                className="sec-ghost"
                                onClick={() =>
                                  void copyText(buildInviteLink(code), admCopy.copiedLink)
                                }
                              >
                                {admCopy.copyLink}
                              </button>
                            </div>
                          </div>
                          <div className="invite-qr-box">
                            <QRCodeSVG
                              value={buildInviteLink(code)}
                              size={148}
                              level="M"
                              marginSize={2}
                              bgColor="#ffffff"
                              fgColor="#111111"
                            />
                            <small>{admCopy.qrCaption}</small>
                          </div>
                        </div>
                      )}

                      {inv.status === 'OPEN' && isActive && (
                        <div className="panel-actions">
                          <button
                            type="button"
                            className="sec-ghost danger-outline"
                            disabled={Boolean(busy)}
                            onClick={() => void handleRevoke(inv.id)}
                          >
                            {admCopy.revoke}
                          </button>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {isCourse && (
            <section className="sec-card">
              <h3>
                {admCopy.requestsTitle} ({data.requests.length})
              </h3>
              {data.requests.length === 0 ? (
                <p className="sec-muted">{admCopy.requestsEmpty}</p>
              ) : (
                <div className="panel-list">
                  {data.requests.map((req) => (
                    <article key={req.id} className="panel-item">
                      <div className="panel-item-head">
                        <div className="panel-item-title">
                          <strong>{req.name}</strong>
                          <span className="spacecode">
                            {sanitizePublicIdentifier(req.studentNumber, COPY.campus.absent)}
                          </span>
                        </div>
                        <span className="sec-pill warn">
                          {req.status in admCopy.statuses
                            ? admCopy.statuses[req.status as InviteStatus]
                            : admCopy.statuses.PENDING}
                        </span>
                      </div>
                      {req.status === 'PENDING' && isActive && (
                        <div className="panel-actions">
                          <button
                            type="button"
                            className="sec-primary"
                            disabled={Boolean(busy)}
                            onClick={() => void handleRequestDecision(req.id, true)}
                          >
                            {admCopy.approveRequest}
                          </button>
                          <button
                            type="button"
                            className="sec-ghost danger-outline"
                            disabled={Boolean(busy)}
                            onClick={() => void handleRequestDecision(req.id, false)}
                          >
                            {admCopy.rejectRequest}
                          </button>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          {isCourse && (
            <section className="sec-card">
              <h3>
                {admCopy.rosterTitle} ({data.roster.length})
              </h3>
              {data.roster.length === 0 ? (
                <p className="sec-muted">{admCopy.rosterEmpty}</p>
              ) : (
                <div className="panel-list">
                  {data.roster.map((row) => {
                    const safeNum = sanitizePublicIdentifier(row.studentNumber, COPY.campus.absent);
                    const restoring = restoreTarget === row.studentNumber;
                    return (
                      <article
                        key={row.studentNumber + ':' + row.name}
                        className="panel-item compact"
                      >
                        <div className="panel-item-head">
                          <div className="panel-item-title">
                            <strong>{row.name}</strong>
                            <span className="spacecode">{safeNum}</span>
                          </div>
                          <div className="panel-actions">
                            <span className={'sec-pill ' + rosterTone(row.status)}>
                              {admCopy.rosterStatuses[row.status]}
                            </span>
                            {row.status === 'EXITED' && isActive && !restoring && (
                              <button
                                type="button"
                                className="sec-ghost"
                                disabled={Boolean(busy)}
                                onClick={() => {
                                  setRestoreTarget(row.studentNumber);
                                  setRestoreReason('');
                                  setError('');
                                }}
                              >
                                {admCopy.restoreAction}
                              </button>
                            )}
                          </div>
                        </div>
                        {restoring && (
                          <div className="panel-inline-form">
                            <p className="sec-muted">{admCopy.restoreHint}</p>
                            <label className="sec-field">
                              <span>{admCopy.restoreReasonLabel}</span>
                              <input
                                type="text"
                                maxLength={300}
                                value={restoreReason}
                                placeholder={admCopy.restoreReasonPlaceholder}
                                disabled={Boolean(busy)}
                                onChange={(e) => setRestoreReason(e.target.value)}
                              />
                            </label>
                            <div className="panel-actions">
                              <button
                                type="button"
                                className="sec-primary"
                                disabled={Boolean(busy)}
                                onClick={() => void handleRestore(row.studentNumber)}
                              >
                                {admCopy.restoreConfirm}
                              </button>
                              <button
                                type="button"
                                className="sec-ghost"
                                disabled={Boolean(busy)}
                                onClick={() => setRestoreTarget(null)}
                              >
                                {COPY.campus.cancel}
                              </button>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </>
      ) : null}
    </div>
  );
}
