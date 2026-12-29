import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { COPY, type SessionUser } from '@campus-ai/shared';
import { endSession, restoreSession, type SessionState } from './session.js';
import { portalRoute } from './routing.js';
import { Icon } from './components/Icon.js';
import { LoginPage } from './pages/LoginPage.js';
import { OpsLogin, OpsConsole } from './pages/OpsPortal.js';
const CampusWorkspace = lazy(() =>
  import('./pages/CampusWorkspace.js').then((m) => ({ default: m.CampusWorkspace })),
);

const schoolLogo = new URL('./assets/bfa-logo-horizontal.png', import.meta.url).href;

export function App() {
  const path = location.pathname;
  const ops = /^\/ops(?:\/|$)/.test(path);
  const [session, setSession] = useState<SessionState>({ phase: 'checking' });
  const [attempt, setAttempt] = useState(0);
  const [logout, setLogout] = useState<'idle' | 'pending' | 'failed'>('idle');
  const key = ops ? 'ops_theme' : 'campus_theme';
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = localStorage.getItem(key);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      /* private browsing */
    }
    return ops ? 'dark' : 'light';
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(key, theme);
    } catch {
      /* session-only preference */
    }
  }, [theme, key]);
  useEffect(() => {
    const controller = new AbortController();
    void restoreSession(controller.signal).then((next) => {
      if (!controller.signal.aborted) setSession(next);
    });
    return () => controller.abort();
  }, [attempt]);
  const user = session.phase === 'authenticated' ? session.user : null;
  const route = portalRoute(path, user);
  const ready = session.phase === 'guest' || session.phase === 'authenticated';
  useEffect(() => {
    if (ready && route.redirect) location.replace(route.redirect);
  }, [ready, route.redirect]);
  useEffect(() => {
    document.title = ops
      ? path === '/ops/login'
        ? COPY.ops.login
        : COPY.ops.title
      : COPY.brand.documentTitle;
  }, [ops, path]);
  function authenticated(user: SessionUser) {
    setSession({ phase: 'authenticated', user });
  }
  async function signOut() {
    if (logout === 'pending') return;
    setLogout('pending');
    if (await endSession()) {
      setLogout('idle');
      setSession({ phase: 'guest' });
    } else setLogout('failed');
  }
  const next = theme === 'dark' ? 'light' : 'dark';
  const themeButton = (
    <button
      type="button"
      className="theme-button"
      aria-label={COPY.theme[next].switchLabel}
      onClick={() => setTheme(next)}
    >
      <Icon name={next === 'light' ? 'sun' : 'moon'} />
      {COPY.theme[next].label}
    </button>
  );
  const restore = () => {
    setSession({ phase: 'checking' });
    setAttempt((n) => n + 1);
  };
  const waiting = (
    <section className="login-panel session-panel" role="status">
      <p>
        {session.phase === 'unavailable'
          ? COPY.login.session.unavailable
          : COPY.login.session.checking}
      </p>
      {session.phase === 'unavailable' && (
        <button className="primary-button" onClick={restore}>
          {COPY.login.session.retry}
        </button>
      )}
    </section>
  );
  const logoutError =
    logout === 'failed' ? (
      <p className="portal-error" role="alert">
        {COPY.login.session.logoutFailed}
      </p>
    ) : null;
  if (ops)
    return (
      <div className="ops-portal">
        <header className="ops-bar">
          <strong>
            <Icon name="PLATFORM_OPS" />
            {COPY.ops.brand}
          </strong>
          {ready && user?.role === 'PLATFORM_OPS' && (
            <>
              <span>{user.tenantName}</span>
              <span role="status">
                {user.displayName} · {user.account}
              </span>
              <button disabled={logout === 'pending'} onClick={signOut}>
                {COPY.login.session.logout}
              </button>
            </>
          )}
          {themeButton}
        </header>
        {logoutError}
        {!ready || route.redirect ? (
          waiting
        ) : route.page === 'ops' && user ? (
          <OpsConsole user={user} onExpired={restore} />
        ) : (
          <OpsLogin onAuthenticated={authenticated} />
        )}
      </div>
    );
  if (ready && route.page === 'campus' && user)
    return (
      <>
        {logoutError}
        <Suspense fallback={waiting}>
          <CampusWorkspace
            user={user}
            onLogout={signOut}
            onExpired={restore}
            onTheme={() => setTheme(next)}
          />
        </Suspense>
      </>
    );
  return (
    <div className="app-frame">
      <header className="app-bar">
        <div className="brand">
          <img className="brand-logo" src={schoolLogo} alt={COPY.brand.logoAlt} height="36" />
          <span className="brand-divider" aria-hidden="true" />
          <strong>{COPY.brand.product}</strong>
        </div>
        {themeButton}
      </header>
      <main className="login-stage">
        {ready && route.page === 'login' ? <LoginPage onAuthenticated={authenticated} /> : waiting}
      </main>
    </div>
  );
}
