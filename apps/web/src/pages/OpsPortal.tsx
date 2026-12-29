import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  COPY,
  copyLabel,
  formatCopy,
  LoginResponseSchema,
  OpsLoginRequestSchema,
  OpenTicketSchema,
  OpsOverviewSchema,
  TicketDetailSchema,
  PatrolStatusSchema,
  IdResultSchema,
  ProviderDecisionSchema,
  type SessionUser,
  type OpsOverview,
  type PatrolStatus,
  type TicketDetail,
} from '@campus-ai/shared';
import { api, errorText, RequestError, segment } from '../adapters/http.js';
import './ops.css';
const c = COPY.ops;
const nodeLabels = { ...COPY.campus.runStatus, ...c.nodeStatus };

export function OpsLogin({ onAuthenticated }: { onAuthenticated: (user: SessionUser) => void }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    const identifier = String(data.get('account')).trim(),
      split = identifier.indexOf('/');
    const request = OpsLoginRequestSchema.safeParse({
      ...(split >= 0 && { tenantCode: identifier.slice(0, split) }),
      account: identifier.slice(split + 1),
      password: data.get('password'),
    });
    if (!request.success) {
      setError(COPY.errors.login.invalidRequest);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { user } = await api('/ops/auth/login', LoginResponseSchema, { body: request.data });
      onAuthenticated(user);
    } catch (err) {
      setError(
        err instanceof RequestError && err.code === 'CAMPUS_CHANNEL_REQUIRED'
          ? COPY.errors.login.campusRequired
          : err instanceof RequestError && err.status === 401
            ? COPY.errors.login.invalidCredentials
            : errorText(err),
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="ops-login">
      <form onSubmit={submit}>
        <h1>{c.login}</h1>
        <label>
          {c.account}
          <input autoComplete="username" name="account" placeholder={c.accountHint} required />
        </label>
        <label>
          {c.password}
          <input type="password" name="password" autoComplete="current-password" required />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="ops-primary" disabled={busy}>
          {busy ? COPY.login.submitting : COPY.login.submit}
        </button>
      </form>
    </main>
  );
}
export function OpsConsole({ user, onExpired }: { user: SessionUser; onExpired: () => void }) {
  const [data, setData] = useState<OpsOverview>(),
    [detail, setDetail] = useState<TicketDetail>(),
    [patrol, setPatrol] = useState<PatrolStatus>();
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [reload, setReload] = useState(0);
  const alive = useRef(true),
    onExpire = useRef(onExpired);
  onExpire.current = onExpired;
  const patrolKey = useRef(''),
    [poll, setPoll] = useState(0);
  const refresh = () => setReload((n) => n + 1);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  function fault(err: unknown) {
    if (err instanceof RequestError && (err.status === 401 || err.code === 'ACCOUNT_DISABLED'))
      onExpire.current();
    else {
      if (err instanceof RequestError && err.status === 403) setDetail(undefined);
      setError(errorText(err));
    }
  }
  useEffect(() => {
    const abort = new AbortController();
    void api('/ops/overview', OpsOverviewSchema, { signal: abort.signal })
      .then((d) => {
        if (!abort.signal.aborted) {
          setData(d);
          setDetail((old) => (d.tickets.some((t) => t.id === old?.id) ? old : undefined));
        }
      })
      .catch((e) => {
        if (!abort.signal.aborted) fault(e);
      });
    return () => abort.abort();
  }, [reload]);
  const job = patrol?.id;
  useEffect(() => {
    if (!job) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + 120000;
    async function check() {
      try {
        const p = await api('/ops/patrols/' + segment(job!), PatrolStatusSchema, {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setPatrol(p);
        if (p.status === 'QUEUED' || p.status === 'RUNNING') {
          if (Date.now() < deadline) timer = setTimeout(check, 1200);
          else setNotice(c.awaitWorker);
        } else {
          patrolKey.current = '';
          refresh();
        }
      } catch (e) {
        if (!abort.signal.aborted) fault(e);
      }
    }
    void check();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [job, poll]);
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await fn();
      if (alive.current) refresh();
    } catch (e) {
      if (alive.current) fault(e);
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  const ticketUrl = (id: string) => '/ops/tickets/' + segment(id);
  const read = async (id: string) => setDetail(await api(ticketUrl(id), TicketDetailSchema));
  const pending = patrol?.status === 'QUEUED' || patrol?.status === 'RUNNING';
  return (
    <main className="ops-console" aria-busy={busy}>
      <div className="ops-heading">
        <h1>{c.title}</h1>
        <button
          onClick={() => {
            setError('');
            refresh();
            if (job) setPoll((n) => n + 1);
          }}
        >
          {c.refresh}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!data ? (
        <p role="status">{COPY.campus.loading}</p>
      ) : (
        <>
          <section>
            <h2>{c.overview}</h2>
            <div className="ops-summary">
              <b>{user.tenantName}</b>
              <span>
                {c.incidentCount} <strong>{data.incidentCount}</strong>
              </span>
              <span>
                {c.deadLetters} <strong>{data.dlqCount}</strong>
              </span>
            </div>
            {data.semesters.map((s) => {
              const limit = (BigInt(s.totalPoolPoints) * 98n + 99n) / 100n,
                critical = BigInt(s.exposurePoints) * 100n >= BigInt(s.totalPoolPoints) * 98n;
              return (
                <div className="ops-term" key={s.id}>
                  <h3>
                    {s.termCode}{' '}
                    <small>{s.isPausedByAdmin ? c.paused : critical ? c.critical : c.normal}</small>
                  </h3>
                  <dl>
                    {[
                      [c.total, s.totalPoolPoints],
                      [
                        c.remaining,
                        String(BigInt(s.regularAvailPoints) + BigInt(s.reserveAvailPoints)),
                      ],
                      [c.capacity, String(BigInt(s.totalPoolPoints) - BigInt(s.exposurePoints))],
                      [c.water, s.exposurePoints],
                      [c.threshold, String(limit)],
                    ].map(([a, b]) => (
                      <div key={a}>
                        <dt>{a}</dt>
                        <dd>{BigInt(b!).toLocaleString('zh-CN')}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              );
            })}
            {!data.semesters.length && <p>{c.empty}</p>}
          </section>
          <section>
            <h2>{c.exceptions}</h2>
            {data.incidents.map((i) => (
              <form
                className="ops-row"
                key={i.id}
                onSubmit={(e) => {
                  e.preventDefault();
                  const reason = new FormData(e.currentTarget).get('reason');
                  void act(async () => {
                    const body = OpenTicketSchema.parse({ reason, targetTaskId: i.id });
                    const { id } = await api('/ops/tickets', IdResultSchema, { body });
                    await read(id);
                  });
                }}
              >
                <code>{i.id}</code>
                <span>{COPY.campus.runStatus[i.status]}</span>
                <input
                  aria-label={c.reason}
                  name="reason"
                  placeholder={c.reason}
                  required
                  maxLength={2000}
                />
                <button disabled={busy}>{c.open}</button>
              </form>
            ))}
            {!data.incidents.length && <p>{c.empty}</p>}
            <h3>{c.tickets}</h3>
            {data.tickets.map((t) => (
              <div className="ops-row" key={t.id}>
                <code>{t.targetTaskId}</code>
                <button disabled={busy} onClick={() => void act(() => read(t.id))}>
                  {c.detail}
                </button>
              </div>
            ))}
            {!data.tickets.length && <p>{c.empty}</p>}
            {detail && (
              <article className="ops-ticket">
                <h3>
                  {c.ticketId} · {detail.id}
                </h3>
                <p>
                  {c.taskId} · {detail.run.id} · {COPY.campus.runStatus[detail.run.status]}
                </p>
                {detail.nodes.map((n) => (
                  <div key={n.id}>
                    <p>
                      <code>{n.id}</code> · {copyLabel(nodeLabels, n.status, c.unknownState)} ·{' '}
                      {copyLabel(c.settlementStatus, n.settlementSubstatus, c.unknownState)}
                    </p>
                    {n.status === 'UNKNOWN_TIMEOUT' && (
                      <form
                        className="ops-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const f = new FormData(e.currentTarget);
                          void act(async () => {
                            const body = ProviderDecisionSchema.parse({
                              logicalAttempt: n.logicalAttempt,
                              evidenceVersion: n.evidenceVersion,
                              outcome: f.get('outcome'),
                              reason: f.get('reason'),
                              ...(f.get('upstream') && { upstreamTaskId: f.get('upstream') }),
                            });
                            await api(
                              ticketUrl(detail.id) + '/nodes/' + segment(n.id) + '/reconcile',
                              IdResultSchema,
                              { body },
                            );
                            await read(detail.id);
                          });
                        }}
                      >
                        <select name="outcome" aria-label={c.decision}>
                          {Object.entries(c.decisions).map(([k, l]) => (
                            <option key={k} value={k}>
                              {l}
                            </option>
                          ))}
                        </select>
                        <input name="upstream" aria-label={c.upstream} placeholder={c.upstream} />
                        <input
                          name="reason"
                          required
                          placeholder={c.reason}
                          aria-label={c.reason}
                        />
                        <button disabled={busy}>{c.resolve}</button>
                      </form>
                    )}
                  </div>
                ))}
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      await api(ticketUrl(detail.id) + '/close', IdResultSchema, { post: true });
                      setDetail(undefined);
                      setNotice(c.closed);
                    })
                  }
                >
                  {c.close}
                </button>
              </article>
            )}
          </section>
          <section>
            <h2>{c.patrol}</h2>
            <p>{c.patrolHelp}</p>
            <button
              disabled={busy || pending}
              onClick={() =>
                void act(async () => {
                  patrolKey.current ||= crypto.randomUUID();
                  const { id } = await api('/ops/patrols', IdResultSchema, {
                    post: true,
                    status: 202,
                    key: patrolKey.current,
                  });
                  setPatrol({ id, status: 'QUEUED', checked: 0 });
                })
              }
            >
              {c.trigger}
            </button>
            {patrol && (
              <p role="status">
                {c.patrolState[patrol.status]} · {formatCopy(c.checked, { count: patrol.checked })}
              </p>
            )}
          </section>
          <section>
            <h2>{c.alerts}</h2>
            <h3>
              {c.deadLetters} · {data.dlqCount}
            </h3>
            {data.deadLetters.map((d) => (
              <p key={d.id}>
                <code>{d.id}</code> · {copyLabel(c.deliveryEvents, d.eventType, c.otherEvent)} ·{' '}
                {d.aggregateId} · {c.attempts} {d.attempts}
              </p>
            ))}
            {!data.deadLetters.length && <p>{c.empty}</p>}
            <h3>
              {c.fees} · {data.fees.length}
            </h3>
            {data.fees.map((f) => (
              <p key={f.id}>
                {f.workflowRunId} · {f.frozenPoints} {c.points}
              </p>
            ))}
            {!data.fees.length && <p>{c.empty}</p>}
          </section>
        </>
      )}
    </main>
  );
}
