import { useEffect, useRef, useState } from 'react';
import { COPY, type SessionUser } from '@campus-ai/shared';
import { errorText, RequestError } from '../adapters/http.js';
import { sanitizePublicIdentifier } from '../adapters/auth-contracts.js';
import type { ClaimStatus, IdentityClaimItem } from '../adapters/admission-contracts.js';
import { decideIdentityClaim, fetchIdentityClaims } from '../admission-actions.js';

const claimsCopy = COPY.campus.claims;

function claimTone(status: ClaimStatus): string {
  if (status === 'VERIFIED') return 'good';
  if (status === 'PENDING') return 'warn';
  return 'err';
}

export function IdentityClaimsPanel({
  role,
  onExpired,
  onWorkspaceRefresh,
}: {
  role: SessionUser['role'];
  onExpired: () => void;
  onWorkspaceRefresh: () => void;
}) {
  const isAdmin = role === 'SCHOOL_ADMIN';
  const [items, setItems] = useState<IdentityClaimItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [filter, setFilter] = useState<'ALL' | 'PENDING' | 'CONFLICT'>('ALL');
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void fetchIdentityClaims(controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setItems(list);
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
  }, [reloadTick]);

  async function handleDecide(item: IdentityClaimItem, approve: boolean) {
    if (busyId) return;
    setError('');
    setNotice('');
    const reason = (reasons[item.id] ?? '').trim();
    if (!reason) {
      setError(claimsCopy.reasonRequired);
      return;
    }
    setBusyId(item.id);
    try {
      await decideIdentityClaim(item.id, { approve, reason });
      setReasons((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      setNotice(approve ? claimsCopy.approvedNotice : claimsCopy.rejectedNotice);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED')) {
        onExpiredRef.current();
        return;
      }
      setError(errorText(err));
    } finally {
      setBusyId('');
    }
  }

  const visible = items.filter((item) => {
    if (filter === 'ALL') return true;
    return item.status === filter;
  });

  return (
    <div className="panel-stack" data-panel="identity-claims">
      <div className="security-head">
        <div>
          <p className="sec-muted">
            {isAdmin ? claimsCopy.subtitleAdmin : claimsCopy.subtitleTeacher}
          </p>
        </div>
        <button
          type="button"
          className="sec-ghost"
          disabled={loading || Boolean(busyId)}
          onClick={() => setReloadTick((n) => n + 1)}
        >
          {COPY.campus.refresh}
        </button>
      </div>

      {isAdmin && (
        <div className="panel-filter-row" role="group" aria-label={claimsCopy.title}>
          <button
            type="button"
            className={filter === 'ALL' ? 'sec-primary' : 'sec-ghost'}
            onClick={() => setFilter('ALL')}
          >
            {claimsCopy.filterAll} ({items.length})
          </button>
          <button
            type="button"
            className={filter === 'PENDING' ? 'sec-primary' : 'sec-ghost'}
            onClick={() => setFilter('PENDING')}
          >
            {claimsCopy.filterPending} ({items.filter((i) => i.status === 'PENDING').length})
          </button>
          <button
            type="button"
            className={filter === 'CONFLICT' ? 'sec-primary' : 'sec-ghost'}
            onClick={() => setFilter('CONFLICT')}
          >
            {claimsCopy.filterConflict} ({items.filter((i) => i.status === 'CONFLICT').length})
          </button>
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
        {loading ? (
          <p className="sec-muted" role="status">
            {claimsCopy.loading}
          </p>
        ) : loadError ? (
          <div className="sec-retry">
            <p className="sec-muted">{loadError || claimsCopy.loadFailed}</p>
            <button type="button" className="sec-ghost" onClick={() => setReloadTick((n) => n + 1)}>
              {COPY.login.session.retry}
            </button>
          </div>
        ) : visible.length === 0 ? (
          <p className="sec-muted">{claimsCopy.empty}</p>
        ) : (
          <div className="panel-list">
            {visible.map((item) => {
              const studentNum = sanitizePublicIdentifier(item.studentNumber, COPY.campus.absent);
              const isActionable =
                item.status === 'PENDING' || (isAdmin && item.status === 'CONFLICT');
              const isConflictTeacher = item.status === 'CONFLICT' && !isAdmin;
              return (
                <article key={item.id} className="panel-item">
                  <div className="panel-item-head">
                    <div className="panel-item-title">
                      <strong>{item.name}</strong>
                      <span className="spacecode">{studentNum}</span>
                    </div>
                    <span className={'sec-pill ' + claimTone(item.status)}>
                      {claimsCopy.statuses[item.status]}
                    </span>
                  </div>
                  {item.reason && <p className="sec-muted">{item.reason}</p>}
                  {isConflictTeacher && (
                    <p className="sec-banner warn">{claimsCopy.conflictAdminOnly}</p>
                  )}
                  {isActionable && (
                    <div className="panel-inline-form">
                      <label className="sec-field">
                        <span>{claimsCopy.reasonLabel}</span>
                        <input
                          type="text"
                          maxLength={300}
                          value={reasons[item.id] ?? ''}
                          placeholder={claimsCopy.reasonPlaceholder}
                          disabled={busyId === item.id}
                          onChange={(e) =>
                            setReasons((prev) => ({ ...prev, [item.id]: e.target.value }))
                          }
                        />
                      </label>
                      <div className="panel-actions">
                        <button
                          type="button"
                          className="sec-primary"
                          disabled={Boolean(busyId)}
                          onClick={() => void handleDecide(item, true)}
                        >
                          {claimsCopy.approve}
                        </button>
                        <button
                          type="button"
                          className="sec-ghost danger-outline"
                          disabled={Boolean(busyId)}
                          onClick={() => void handleDecide(item, false)}
                        >
                          {claimsCopy.reject}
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
    </div>
  );
}
