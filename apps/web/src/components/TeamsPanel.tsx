import { useEffect, useRef, useState, type FormEvent } from 'react';
import { COPY, formatCopy, type SessionUser } from '@campus-ai/shared';
import { errorText, RequestError } from '../adapters/http.js';
import { formatPoints } from '../adapters/campus-data.js';
import {
  formatDueAt,
  fromDatetimeLocalValue,
  toDatetimeLocalValue,
} from '../adapters/contracts.js';
import { sanitizePublicIdentifier } from '../adapters/auth-contracts.js';
import type { SpaceTeamsView } from '../adapters/admission-contracts.js';
import {
  autoAssignSpaceTeams,
  configureSpaceTeams,
  createSpaceTeam,
  dissolveSpaceTeam,
  fetchSpaceTeams,
  joinSpaceTeam,
  leaveSpaceTeam,
  renameSpaceTeam,
  setSpaceTeamLeader,
} from '../admission-actions.js';

const teamCopy = COPY.campus.teams;
const limitLabel = (value: number) => (value === 10000 ? COPY.campus.unlimited : value);

export interface TeamMemberOption {
  userId: string;
  displayName: string;
  studentNumber: string | null | undefined;
  status: string;
}

export function TeamsPanel({
  spaceId,
  spaceStatus,
  user,
  canManage,
  members,
  onExpired,
  onWorkspaceRefresh,
}: {
  spaceId: string;
  spaceStatus: 'ACTIVE' | 'ARCHIVED';
  user: SessionUser;
  canManage: boolean;
  members: TeamMemberOption[];
  onExpired: () => void;
  onWorkspaceRefresh: () => void;
}) {
  const isTeacher = user.role === 'TEACHER' && canManage;
  const isStudent = user.role === 'STUDENT';
  const isActive = spaceStatus === 'ACTIVE';

  const [view, setView] = useState<SpaceTeamsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);

  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // Teacher rule form
  const [minSize, setMinSize] = useState('1');
  const [maxSize, setMaxSize] = useState('5');
  const [maxGroups, setMaxGroups] = useState('20');
  const [allowCreate, setAllowCreate] = useState(true);
  const [allowJoin, setAllowJoin] = useState(true);
  const [locked, setLocked] = useState(false);
  const [deadlineLocal, setDeadlineLocal] = useState('');

  // Teacher auto-group, leader & rename state
  const [autoSize, setAutoSize] = useState('4');
  const [leaderPick, setLeaderPick] = useState<Record<string, string>>({});
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  // Student create team form
  const [newTeamName, setNewTeamName] = useState('');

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
    setNotice('');
    setError('');
    setNewTeamName('');
    setRenamingId(null);
    setRenameValue('');
  }, [spaceId]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    void fetchSpaceTeams(spaceId, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setView(res);
          setMinSize(String(res.rules.minSize));
          setMaxSize(res.rules.maxSize === 10000 ? '' : String(res.rules.maxSize));
          setMaxGroups(res.rules.maxGroups === 10000 ? '' : String(res.rules.maxGroups));
          setAllowCreate(res.rules.allowCreate);
          setAllowJoin(res.rules.allowJoin);
          setLocked(res.rules.locked);
          setDeadlineLocal(toDatetimeLocalValue(res.rules.deadline));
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

  const activeMembers = members.filter((m) => m.status === 'ACTIVE');
  const memberNameById = new Map(members.map((m) => [m.userId, m.displayName]));

  function resolveLeaderLabel(leaderId: string | null | undefined): string {
    if (!leaderId) return teamCopy.noLeader;
    if (leaderId === user.userId) return user.displayName;
    const found = memberNameById.get(leaderId);
    if (found) return found;
    return teamCopy.leaderAssigned;
  }

  async function handleSaveRules(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !isTeacher || !isActive) return;
    setError('');
    setNotice('');
    const minN = Number(minSize);
    const maxN = Number(maxSize || 10000);
    const maxG = Number(maxGroups || 10000);
    if (
      !Number.isInteger(minN) ||
      !Number.isInteger(maxN) ||
      !Number.isInteger(maxG) ||
      minN < 1 ||
      maxN < minN ||
      maxG < 1
    ) {
      setError(teamCopy.rulesInvalid);
      return;
    }
    let deadline: string | null = null;
    try {
      deadline = fromDatetimeLocalValue(deadlineLocal);
    } catch {
      setError(COPY.errors.api.INVALID_DUE_AT);
      return;
    }
    setBusy('configure');
    try {
      await configureSpaceTeams(spaceId, {
        minSize: minN,
        maxSize: maxN,
        maxGroups: maxG,
        allowCreate,
        allowJoin,
        locked,
        deadline,
      });
      setNotice(teamCopy.rulesSaved);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleAutoAssign(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !isTeacher || !isActive) return;
    setError('');
    setNotice('');
    const size = Number(autoSize);
    if (!Number.isInteger(size) || size < 1) {
      setError(teamCopy.autoInvalid);
      return;
    }
    setBusy('auto');
    try {
      await autoAssignSpaceTeams(spaceId, size);
      setNotice(teamCopy.autoDone);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleSetLeader(groupId: string) {
    if (busy || !isTeacher || !isActive) return;
    const userId = leaderPick[groupId];
    if (!userId) return;
    setError('');
    setNotice('');
    setBusy('leader:' + groupId);
    try {
      await setSpaceTeamLeader(spaceId, { userId, groupId });
      setNotice(teamCopy.leaderSaved);
      setReloadTick((n) => n + 1);
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleRename(groupId: string) {
    if (busy || !isTeacher || !isActive) return;
    setError('');
    setNotice('');
    const nextName = renameValue.trim();
    if (!nextName) {
      setError(teamCopy.renameRequired);
      return;
    }
    setBusy('rename:' + groupId);
    try {
      await renameSpaceTeam(spaceId, { groupId, name: nextName });
      setRenamingId(null);
      setRenameValue('');
      setNotice(teamCopy.renamed);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleDissolve(groupId: string) {
    if (busy || !isTeacher || !isActive) return;
    setError('');
    setNotice('');
    setBusy('dissolve:' + groupId);
    try {
      await dissolveSpaceTeam(spaceId, groupId);
      setNotice(teamCopy.dissolved);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleCreateTeam(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || !isStudent || !isActive) return;
    setError('');
    setNotice('');
    const name = newTeamName.trim();
    if (!name) {
      setError(teamCopy.teamNameRequired);
      return;
    }
    setBusy('create');
    try {
      await createSpaceTeam(spaceId, name);
      setNewTeamName('');
      setNotice(teamCopy.created);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleJoinTeam(groupId: string) {
    if (busy || !isStudent || !isActive) return;
    setError('');
    setNotice('');
    setBusy('join:' + groupId);
    try {
      await joinSpaceTeam(spaceId, groupId);
      setNotice(teamCopy.joined);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  async function handleLeaveTeam() {
    if (busy || !isStudent || !isActive) return;
    setError('');
    setNotice('');
    setBusy('leave');
    try {
      await leaveSpaceTeam(spaceId);
      setNotice(teamCopy.left);
      setReloadTick((n) => n + 1);
      onWorkspaceRefresh();
    } catch (err) {
      handleError(err);
    } finally {
      setBusy('');
    }
  }

  const canStudentCreate = Boolean(
    isStudent &&
    isActive &&
    view &&
    !view.rules.locked &&
    view.rules.allowCreate &&
    !view.myGroupId,
  );
  const canStudentJoin = Boolean(
    isStudent && isActive && view && !view.rules.locked && view.rules.allowJoin && !view.myGroupId,
  );
  const canStudentLeave = Boolean(
    isStudent &&
    isActive &&
    view &&
    !view.rules.locked &&
    view.rules.allowJoin &&
    Boolean(view.myGroupId),
  );

  return (
    <div className="panel-stack space-subpanel" data-panel="space-teams">
      <div className="security-head">
        <h2>{teamCopy.title}</h2>
      </div>

      <p className="sec-banner info">
        {isTeacher ? teamCopy.statsDisclaimer : teamCopy.studentWalletNote}
      </p>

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
            {teamCopy.loading}
          </p>
        </section>
      ) : loadError ? (
        <section className="sec-card">
          <div className="sec-retry">
            <p className="sec-muted">{loadError || teamCopy.loadFailed}</p>
            <button type="button" className="sec-ghost" onClick={() => setReloadTick((n) => n + 1)}>
              {COPY.login.session.retry}
            </button>
          </div>
        </section>
      ) : view ? (
        <>
          {isTeacher && isActive ? (
            <div className="sec-grid">
              <section className="sec-card">
                <h3>{teamCopy.rulesTitle}</h3>
                <form onSubmit={handleSaveRules} noValidate>
                  <div className="panel-form-grid">
                    <label className="sec-field">
                      <span>{teamCopy.minSize}</span>
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        value={minSize}
                        disabled={Boolean(busy)}
                        onChange={(e) => setMinSize(e.target.value)}
                      />
                    </label>
                    <label className="sec-field">
                      <span>{teamCopy.maxSize}</span>
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        placeholder={COPY.campus.unlimited}
                        value={maxSize}
                        disabled={Boolean(busy)}
                        onChange={(e) => setMaxSize(e.target.value)}
                      />
                    </label>
                    <label className="sec-field">
                      <span>{teamCopy.maxGroups}</span>
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        placeholder={COPY.campus.unlimited}
                        value={maxGroups}
                        disabled={Boolean(busy)}
                        onChange={(e) => setMaxGroups(e.target.value)}
                      />
                    </label>
                    <label className="sec-field">
                      <span>{teamCopy.deadline}</span>
                      <input
                        type="datetime-local"
                        value={deadlineLocal}
                        disabled={Boolean(busy)}
                        onChange={(e) => setDeadlineLocal(e.target.value)}
                      />
                    </label>
                  </div>
                  <label className="check-option">
                    <input
                      type="checkbox"
                      checked={allowCreate}
                      disabled={Boolean(busy)}
                      onChange={(e) => setAllowCreate(e.target.checked)}
                    />
                    <span>{teamCopy.allowCreate}</span>
                  </label>
                  <label className="check-option">
                    <input
                      type="checkbox"
                      checked={allowJoin}
                      disabled={Boolean(busy)}
                      onChange={(e) => setAllowJoin(e.target.checked)}
                    />
                    <span>{teamCopy.allowJoin}</span>
                  </label>
                  <label className="check-option">
                    <input
                      type="checkbox"
                      checked={locked}
                      disabled={Boolean(busy)}
                      onChange={(e) => setLocked(e.target.checked)}
                    />
                    <span>{teamCopy.locked}</span>
                  </label>
                  <div className="panel-actions">
                    <button type="submit" className="sec-primary" disabled={Boolean(busy)}>
                      {teamCopy.saveRules}
                    </button>
                  </div>
                </form>
              </section>

              <section className="sec-card">
                <h3>{teamCopy.autoTitle}</h3>
                <form onSubmit={handleAutoAssign} noValidate>
                  <label className="sec-field">
                    <span>{teamCopy.autoSize}</span>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      value={autoSize}
                      disabled={Boolean(busy)}
                      onChange={(e) => setAutoSize(e.target.value)}
                    />
                  </label>
                  <button type="submit" className="sec-primary" disabled={Boolean(busy)}>
                    {teamCopy.autoSubmit}
                  </button>
                </form>
              </section>
            </div>
          ) : (
            <section className="sec-card">
              <div className="panel-item-head">
                <h3>{teamCopy.rulesTitle}</h3>
                <span className={'sec-pill ' + (view.rules.locked ? 'warn' : 'good')}>
                  {view.rules.locked ? teamCopy.lockedBadge : teamCopy.openBadge}
                </span>
              </div>
              <div className="panel-meta-line">
                <span>
                  {teamCopy.minSize}: {view.rules.minSize}
                </span>
                <span>
                  {teamCopy.maxSize}: {limitLabel(view.rules.maxSize)}
                </span>
                <span>
                  {teamCopy.maxGroups}: {limitLabel(view.rules.maxGroups)}
                </span>
                {view.rules.deadline && (
                  <span>
                    {teamCopy.deadline}: {formatDueAt(view.rules.deadline)}
                  </span>
                )}
              </div>
              {canStudentCreate && (
                <form className="panel-form" onSubmit={handleCreateTeam} noValidate>
                  <label className="sec-field">
                    <span>{teamCopy.createTitle}</span>
                    <div className="code-input-row">
                      <input
                        type="text"
                        maxLength={40}
                        value={newTeamName}
                        placeholder={teamCopy.teamNamePlaceholder}
                        disabled={Boolean(busy)}
                        onChange={(e) => setNewTeamName(e.target.value)}
                      />
                      <button type="submit" className="sec-primary" disabled={Boolean(busy)}>
                        {teamCopy.createBtn}
                      </button>
                    </div>
                  </label>
                </form>
              )}
              {canStudentLeave && (
                <div className="panel-actions">
                  <button
                    type="button"
                    className="sec-ghost danger-outline"
                    disabled={Boolean(busy)}
                    onClick={() => void handleLeaveTeam()}
                  >
                    {teamCopy.leaveBtn}
                  </button>
                </div>
              )}
            </section>
          )}

          <section className="sec-card">
            <h3>
              {teamCopy.listTitle} ({view.teams.length})
            </h3>
            {view.teams.length === 0 ? (
              <p className="sec-muted">{teamCopy.empty}</p>
            ) : (
              <div className="panel-list">
                {view.teams.map((team) => {
                  const isMine = view.myGroupId === team.id;
                  const leaderText = resolveLeaderLabel(team.leaderId);
                  return (
                    <article key={team.id} className="panel-item">
                      <div className="panel-item-head">
                        <div className="panel-item-title">
                          <strong>{team.name}</strong>
                          <span className="sec-pill">
                            {formatCopy(teamCopy.memberCount, { size: team.size })}
                          </span>
                          {isMine && <span className="sec-pill good">{teamCopy.myTeamBadge}</span>}
                          {isTeacher && team.points != null && team.points !== '' && (
                            <span className="sec-pill warn" data-team-points="teacher-only">
                              {formatCopy(teamCopy.pointsStat, {
                                points: formatPoints(team.points),
                              })}
                            </span>
                          )}
                        </div>
                        <span className="sec-muted">
                          {teamCopy.leaderLabel}: {leaderText}
                          {team.leaderId ? ' · ' + teamCopy.leaderBadge : ''}
                        </span>
                      </div>

                      {canStudentJoin && (
                        <div className="panel-actions">
                          <button
                            type="button"
                            className="sec-primary"
                            disabled={Boolean(busy)}
                            onClick={() => void handleJoinTeam(team.id)}
                          >
                            {teamCopy.joinBtn}
                          </button>
                        </div>
                      )}

                      {isTeacher && isActive && (
                        <>
                          {renamingId === team.id && (
                            <div className="panel-inline-form">
                              <div className="code-input-row">
                                <input
                                  type="text"
                                  maxLength={80}
                                  value={renameValue}
                                  placeholder={teamCopy.renamePlaceholder}
                                  disabled={Boolean(busy)}
                                  onChange={(e) => setRenameValue(e.target.value)}
                                />
                                <button
                                  type="button"
                                  className="sec-primary"
                                  disabled={Boolean(busy)}
                                  onClick={() => void handleRename(team.id)}
                                >
                                  {teamCopy.renameSave}
                                </button>
                                <button
                                  type="button"
                                  className="sec-ghost"
                                  disabled={Boolean(busy)}
                                  onClick={() => {
                                    setRenamingId(null);
                                    setRenameValue('');
                                  }}
                                >
                                  {COPY.campus.cancel}
                                </button>
                              </div>
                            </div>
                          )}
                          <div className="panel-actions team-teacher-actions">
                            {activeMembers.length > 0 && (
                              <div className="code-input-row team-leader-row">
                                <select
                                  aria-label={teamCopy.setLeaderSelect}
                                  value={leaderPick[team.id] ?? team.leaderId ?? ''}
                                  disabled={Boolean(busy)}
                                  onChange={(e) =>
                                    setLeaderPick((prev) => ({
                                      ...prev,
                                      [team.id]: e.target.value,
                                    }))
                                  }
                                >
                                  <option value="">{teamCopy.setLeaderSelect}</option>
                                  {activeMembers.map((m) => (
                                    <option key={m.userId} value={m.userId}>
                                      {m.displayName} (
                                      {sanitizePublicIdentifier(
                                        m.studentNumber,
                                        COPY.campus.absent,
                                      )}
                                      )
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className="sec-ghost"
                                  disabled={Boolean(busy) || !(leaderPick[team.id] ?? '')}
                                  onClick={() => void handleSetLeader(team.id)}
                                >
                                  {teamCopy.setLeaderBtn}
                                </button>
                              </div>
                            )}
                            <div className="panel-actions">
                              {renamingId !== team.id && (
                                <button
                                  type="button"
                                  className="sec-ghost"
                                  disabled={Boolean(busy)}
                                  onClick={() => {
                                    setRenamingId(team.id);
                                    setRenameValue(team.name);
                                    setError('');
                                  }}
                                >
                                  {teamCopy.renameBtn}
                                </button>
                              )}
                              <button
                                type="button"
                                className="sec-ghost danger-outline"
                                disabled={Boolean(busy)}
                                onClick={() => void handleDissolve(team.id)}
                              >
                                {teamCopy.dissolve}
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
