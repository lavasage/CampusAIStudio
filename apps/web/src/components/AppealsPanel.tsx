import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { COPY, copyLabel, formatCopy, type CampusRun, type SessionUser } from '@campus-ai/shared';
import { formatPoints, type Space } from '../adapters/campus-data.js';
import { formatDueAt } from '../adapters/contracts.js';
import { errorText, RequestError } from '../adapters/http.js';
import type { AppealItem, AppealStatus } from '../adapters/admission-contracts.js';
import { acceptAppeal, createAppeal, fetchAppeals, resolveAppeal } from '../admission-actions.js';
import './appeals-panel.css';

const appealsCopy = COPY.campus.appeals;
const runStatusLabels = COPY.campus.runStatus;

export interface OrderSummaryInfo {
  spaceName: string;
  taskName: string;
  timeText: string;
  statusLabel: string;
  settlementText: string;
  digest: string;
}

function excerptPrompt(prompt: string): string {
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  if (!singleLine) return appealsCopy.orderDigestEmpty;
  return singleLine.length > 60 ? singleLine.slice(0, 60) + '...' : singleLine;
}

export function describeOrder(space: Space, run: CampusRun): OrderSummaryInfo {
  const taskName =
    space.assignments.find((a) => a.id === run.assignmentId)?.title ?? COPY.campus.assignment;
  const timeText = formatDueAt(run.enqueuedAt);
  const statusLabel = copyLabel(runStatusLabels, run.status, run.status);
  const settlementText =
    appealsCopy.settledLabel +
    ' ' +
    formatPoints(run.settledPoints) +
    ' ' +
    COPY.campus.pay +
    ' / ' +
    appealsCopy.frozenLabel +
    ' ' +
    formatPoints(run.frozenPoints) +
    ' ' +
    COPY.campus.pay;
  const stepsPart =
    run.nodes.length > 0
      ? formatCopy(appealsCopy.orderNodesSummary, { count: run.nodes.length }) + ' · '
      : '';
  const digest = stepsPart + excerptPrompt(run.prompt);
  return {
    spaceName: space.name,
    taskName,
    timeText,
    statusLabel,
    settlementText,
    digest,
  };
}

function appealTone(status: AppealStatus): string {
  if (status === 'RESOLVED') return 'good';
  if (status === 'ACCEPTED') return 'live';
  return 'warn';
}

export function AppealsPanel({
  user,
  onExpired,
  spaces,
}: {
  user: SessionUser;
  onExpired: () => void;
  spaces: Space[];
}) {
  const isStudent = user.role === 'STUDENT';
  const isAdmin = user.role === 'SCHOOL_ADMIN';

  const [filterSpaceId, setFilterSpaceId] = useState('');
  const [filterStatus, setFilterStatus] = useState<'ALL' | AppealStatus>('ALL');
  const [appeals, setAppeals] = useState<AppealItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  // Student submission state
  const [submitSpaceId, setSubmitSpaceId] = useState(() => spaces[0]?.id ?? '');
  const [selectedRunId, setSelectedRunId] = useState('');
  const [reason, setReason] = useState('');

  // Admin resolution state
  const [results, setResults] = useState<Record<string, string>>({});

  const [busy, setBusy] = useState('');
  const [noticeId, setNoticeId] = useState('');
  const [error, setError] = useState('');

  const inFlight = useRef(false);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  // Keep selected submission space aligned with available spaces
  useEffect(() => {
    if (!spaces.length) {
      setSubmitSpaceId('');
      setSelectedRunId('');
      return;
    }
    if (!spaces.some((s) => s.id === submitSpaceId)) {
      setSubmitSpaceId(spaces[0]?.id ?? '');
      setSelectedRunId('');
    }
  }, [spaces, submitSpaceId]);

  // The student's submission form needs the appeal flags for every available space.
  const querySpace = isStudent ? undefined : filterSpaceId || undefined;
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void fetchAppeals(querySpace, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setAppeals(list);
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
  }, [querySpace, reloadTick]);

  const spaceById = useMemo(() => new Map(spaces.map((s) => [s.id, s])), [spaces]);
  const runLookup = useMemo(() => {
    const map = new Map<string, { space: Space; run: CampusRun }>();
    for (const sp of spaces) {
      for (const run of sp.runs) {
        map.set(run.id, { space: sp, run });
      }
    }
    return map;
  }, [spaces]);

  const selectedSpace = spaceById.get(submitSpaceId);
  const myRuns = useMemo(() => {
    if (!selectedSpace || !isStudent) return [];
    return selectedSpace.runs.filter((r) => r.studentId === user.userId);
  }, [selectedSpace, isStudent, user.userId]);

  const appealedRunIds = useMemo(() => new Set(appeals.map((a) => a.runId)), [appeals]);
  const selectedRun = myRuns.find((r) => r.id === selectedRunId);
  const selectedSummary =
    selectedSpace && selectedRun ? describeOrder(selectedSpace, selectedRun) : null;

  function handleActionError(err: unknown) {
    if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
      onExpiredRef.current();
      return;
    }
    setError(errorText(err));
  }

  async function handleCreateAppeal(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (inFlight.current || busy || !isStudent) return;
    setError('');
    setNoticeId('');
    if (!selectedRunId) {
      setError(appealsCopy.orderRequired);
      return;
    }
    if (appealedRunIds.has(selectedRunId)) {
      setError(COPY.errors.api.APPEAL_EXISTS);
      return;
    }
    const cleanReason = reason.trim();
    if (cleanReason.length < 1 || cleanReason.length > 500) {
      setError(appealsCopy.reasonInvalid);
      return;
    }
    inFlight.current = true;
    setBusy('create');
    try {
      const created = await createAppeal({ runId: selectedRunId, reason: cleanReason });
      setAppeals((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
      setSelectedRunId('');
      setReason('');
      setFilterSpaceId('');
      setFilterStatus('ALL');
      setNoticeId(created.id);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleActionError(err);
    } finally {
      inFlight.current = false;
      setBusy('');
    }
  }

  async function handleAccept(item: AppealItem) {
    if (inFlight.current || busy || !isAdmin || item.status !== 'OPEN') return;
    setError('');
    setNoticeId('');
    inFlight.current = true;
    setBusy('accept:' + item.id);
    try {
      const updated = await acceptAppeal(item.id);
      setAppeals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      setNoticeId(updated.id);
    } catch (err) {
      handleActionError(err);
    } finally {
      inFlight.current = false;
      setBusy('');
    }
  }

  async function handleResolve(item: AppealItem) {
    if (inFlight.current || busy || !isAdmin || item.status !== 'ACCEPTED') return;
    setError('');
    setNoticeId('');
    if (item.feeReview) {
      setError(COPY.errors.api.FEE_REVIEW_PENDING);
      return;
    }
    const cleanResult = (results[item.id] ?? '').trim();
    if (cleanResult.length < 1 || cleanResult.length > 500) {
      setError(appealsCopy.resultInvalid);
      return;
    }
    inFlight.current = true;
    setBusy('resolve:' + item.id);
    try {
      const updated = await resolveAppeal(item.id, { result: cleanResult });
      setAppeals((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      setResults((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setNoticeId(updated.id);
    } catch (err) {
      handleActionError(err);
    } finally {
      inFlight.current = false;
      setBusy('');
    }
  }

  const visibleAppeals = appeals.filter(
    (item) =>
      (!filterSpaceId || item.spaceId === filterSpaceId) &&
      (filterStatus === 'ALL' || item.status === filterStatus),
  );
  const recent = appeals.find((item) => item.id === noticeId);
  // A refresh may have advanced the ticket since the last local action.
  const notice =
    recent &&
    !loadError &&
    {
      OPEN: appealsCopy.submittedNotice,
      ACCEPTED: isStudent ? appealsCopy.statuses.ACCEPTED : appealsCopy.acceptedNotice,
      RESOLVED: appealsCopy.resolvedNotice,
    }[recent.status];

  return (
    <section className="appeals-panel" data-panel="appeals">
      <div className="appeals-head">
        <span className="appeals-muted">{appealsCopy.noAutoRefundHint}</span>
        <button
          type="button"
          className="appeals-ghost"
          disabled={loading || Boolean(busy)}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {COPY.campus.refresh}
        </button>
      </div>

      {error && (
        <p className="appeals-banner err" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="appeals-banner ok" role="status">
          {notice}
        </p>
      )}

      {isStudent && (
        <section className="appeals-card">
          <h3>{appealsCopy.submitCardTitle}</h3>
          {spaces.length === 0 ? (
            <p className="appeals-muted">{appealsCopy.noSpaces}</p>
          ) : (
            <form onSubmit={handleCreateAppeal} noValidate>
              <div className="appeals-form-grid">
                <label className="appeals-field">
                  <span>{appealsCopy.spaceLabel}</span>
                  <select
                    value={submitSpaceId}
                    disabled={Boolean(busy)}
                    onChange={(e) => {
                      setSubmitSpaceId(e.target.value);
                      setSelectedRunId('');
                      setNoticeId('');
                      if (error) setError('');
                    }}
                  >
                    {spaces.map((sp) => (
                      <option key={sp.id} value={sp.id}>
                        {sp.name}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="appeals-field">
                  <span>{appealsCopy.orderLabel}</span>
                  <select
                    value={selectedRunId}
                    disabled={Boolean(busy) || myRuns.length === 0}
                    onChange={(e) => {
                      setSelectedRunId(e.target.value);
                      setNoticeId('');
                      if (error) setError('');
                    }}
                  >
                    <option value="">
                      {myRuns.length === 0 ? appealsCopy.noOrders : appealsCopy.orderPlaceholder}
                    </option>
                    {selectedSpace &&
                      myRuns.map((run) => {
                        const info = describeOrder(selectedSpace, run);
                        const appealed = appealedRunIds.has(run.id);
                        return (
                          <option key={run.id} value={run.id} disabled={appealed}>
                            {[
                              info.taskName,
                              info.timeText,
                              info.statusLabel,
                              info.settlementText,
                              appealed ? '[' + appealsCopy.alreadyAppealedTag + ']' : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </option>
                        );
                      })}
                  </select>
                </label>
              </div>

              {selectedSummary && (
                <dl className="appeals-order-preview">
                  <div>
                    <dt>{appealsCopy.taskNameLabel}</dt>
                    <dd>{selectedSummary.taskName}</dd>
                  </div>
                  <div>
                    <dt>{appealsCopy.orderTimeLabel}</dt>
                    <dd>{selectedSummary.timeText}</dd>
                  </div>
                  <div>
                    <dt>{appealsCopy.orderStatusLabel}</dt>
                    <dd>{selectedSummary.statusLabel}</dd>
                  </div>
                  <div>
                    <dt>{appealsCopy.orderSettlementLabel}</dt>
                    <dd>{selectedSummary.settlementText}</dd>
                  </div>
                  <div>
                    <dt>{appealsCopy.orderDigestLabel}</dt>
                    <dd>{selectedSummary.digest}</dd>
                  </div>
                </dl>
              )}

              <label className="appeals-field">
                <span>{appealsCopy.reasonLabel}</span>
                <textarea
                  maxLength={500}
                  value={reason}
                  placeholder={appealsCopy.reasonPlaceholder}
                  disabled={Boolean(busy) || myRuns.length === 0}
                  onChange={(e) => {
                    setReason(e.target.value);
                    if (error) setError('');
                  }}
                />
                <span className="appeals-char-count">{reason.trim().length} / 500</span>
              </label>

              <div className="appeals-actions">
                <button
                  type="submit"
                  className="appeals-btn"
                  disabled={Boolean(busy) || myRuns.length === 0}
                >
                  {busy === 'create' ? appealsCopy.submitting : appealsCopy.submitBtn}
                </button>
              </div>
            </form>
          )}
        </section>
      )}

      <section className="appeals-card">
        <div className="appeals-item-head">
          <h3>
            {appealsCopy.listTitle} ({visibleAppeals.length})
          </h3>
        </div>
        <div className="appeals-form-grid">
          <label className="appeals-field">
            <span>{appealsCopy.filterSpace}</span>
            <select
              value={filterSpaceId}
              disabled={loading || Boolean(busy)}
              onChange={(e) => {
                setFilterSpaceId(e.target.value);
                setNoticeId('');
              }}
            >
              <option value="">{appealsCopy.filterAllSpaces}</option>
              {spaces.map((sp) => (
                <option key={sp.id} value={sp.id}>
                  {sp.name}
                </option>
              ))}
            </select>
          </label>
          <label className="appeals-field">
            <span>{appealsCopy.filterStatus}</span>
            <select
              value={filterStatus}
              disabled={loading || Boolean(busy)}
              onChange={(e) => {
                setFilterStatus(e.target.value as 'ALL' | AppealStatus);
                setNoticeId('');
              }}
            >
              <option value="ALL">{appealsCopy.filterAllStatuses}</option>
              <option value="OPEN">{appealsCopy.statuses.OPEN}</option>
              <option value="ACCEPTED">{appealsCopy.statuses.ACCEPTED}</option>
              <option value="RESOLVED">{appealsCopy.statuses.RESOLVED}</option>
            </select>
          </label>
        </div>

        {loading ? (
          <p className="appeals-muted" role="status">
            {appealsCopy.loading}
          </p>
        ) : loadError ? (
          <div className="appeals-actions">
            <p className="appeals-muted">{loadError || appealsCopy.loadFailed}</p>
            <button
              type="button"
              className="appeals-ghost"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              {COPY.login.session.retry}
            </button>
          </div>
        ) : visibleAppeals.length === 0 ? (
          <p className="appeals-muted">{appealsCopy.empty}</p>
        ) : (
          <div className="appeals-list">
            {visibleAppeals.map((item) => {
              const matched = runLookup.get(item.runId);
              const spaceName =
                matched?.space.name ?? spaceById.get(item.spaceId)?.name ?? COPY.campus.spaces;
              const orderInfo = matched ? describeOrder(matched.space, matched.run) : null;
              const runStatusText = copyLabel(runStatusLabels, item.runStatus, item.runStatus);
              const draftResult = results[item.id] ?? '';

              return (
                <article key={item.id} className="appeals-item">
                  <div className="appeals-item-head">
                    <div className="appeals-item-title">
                      <strong>{orderInfo ? orderInfo.taskName : spaceName}</strong>
                      <span className="appeals-pill">{spaceName}</span>
                      <span className="appeals-pill">{runStatusText}</span>
                    </div>
                    <span className={'appeals-pill ' + appealTone(item.status)}>
                      {appealsCopy.statuses[item.status]}
                    </span>
                  </div>

                  {orderInfo && (
                    <div className="appeals-meta">
                      <span>
                        {appealsCopy.orderTimeLabel}: {orderInfo.timeText}
                      </span>
                      <span>
                        {appealsCopy.orderDigestLabel}: {orderInfo.digest}
                      </span>
                    </div>
                  )}

                  <div className="appeals-points">
                    <span>
                      {appealsCopy.frozenLabel}: <strong>{formatPoints(item.frozenPoints)}</strong>{' '}
                      {COPY.campus.pay}
                    </span>
                    <span>
                      {appealsCopy.settledLabel}:{' '}
                      <strong>{formatPoints(item.settledPoints)}</strong> {COPY.campus.pay}
                    </span>
                    <span>
                      {appealsCopy.releasedLabel}:{' '}
                      <strong>{formatPoints(item.releasedPoints)}</strong> {COPY.campus.pay}
                    </span>
                  </div>

                  <div className="appeals-meta">
                    <span>
                      {appealsCopy.createdAtLabel}: {formatDueAt(item.createdAt)}
                    </span>
                    {item.acceptedAt && (
                      <span>
                        {appealsCopy.acceptedAtLabel}: {formatDueAt(item.acceptedAt)}
                      </span>
                    )}
                    {item.resolvedAt && (
                      <span>
                        {appealsCopy.resolvedAtLabel}: {formatDueAt(item.resolvedAt)}
                      </span>
                    )}
                  </div>

                  {item.feeReview && (
                    <p className="appeals-banner warn" role="status">
                      {item.feeNodeIds.length
                        ? formatCopy(appealsCopy.feeReviewPendingBadge, {
                            count: item.feeNodeIds.length,
                          })
                        : COPY.ops.settlementStatus.FEE_RECONCILIATION_REQUIRED}
                    </p>
                  )}

                  <div className="appeals-body-block">
                    <small>{appealsCopy.reasonDisplayLabel}</small>
                    {item.reason}
                  </div>

                  {item.result && (
                    <div className="appeals-body-block">
                      <small>{appealsCopy.resultDisplayLabel}</small>
                      {item.result}
                    </div>
                  )}

                  {isAdmin && item.status === 'OPEN' && (
                    <div className="appeals-actions">
                      <button
                        type="button"
                        className="appeals-btn"
                        disabled={Boolean(busy)}
                        onClick={() => void handleAccept(item)}
                      >
                        {appealsCopy.acceptBtn}
                      </button>
                    </div>
                  )}

                  {isAdmin && item.status === 'ACCEPTED' && (
                    <div className="appeals-resolve-box">
                      {item.feeReview ? (
                        <p className="appeals-muted">{appealsCopy.feeReviewBlockHint}</p>
                      ) : (
                        <>
                          <label className="appeals-field">
                            <span>{appealsCopy.resultLabel}</span>
                            <textarea
                              maxLength={500}
                              value={draftResult}
                              placeholder={appealsCopy.resultPlaceholder}
                              disabled={Boolean(busy)}
                              onChange={(e) => {
                                setResults((prev) => ({ ...prev, [item.id]: e.target.value }));
                                if (error) setError('');
                              }}
                            />
                            <span className="appeals-char-count">
                              {draftResult.trim().length} / 500
                            </span>
                          </label>
                          <div className="appeals-actions">
                            <button
                              type="button"
                              className="appeals-btn"
                              disabled={Boolean(busy)}
                              onClick={() => void handleResolve(item)}
                            >
                              {appealsCopy.resolveBtn}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
