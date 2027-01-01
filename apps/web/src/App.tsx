import { clearWorkspace } from './state/workspaceTabs.js';
import { BrandLockup } from './components/BrandLockup.js';
import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { COPY, type SessionUser } from '@campus-ai/shared';
import { endSession, restoreSession, type SessionState } from './session.js';
import { portalRoute } from './routing.js';
import {
  BRAND_CHANGE_EVENT,
  applyBrandVisuals,
  isBrandCustomized,
  isSmsLoginEnabled,
  loadBrandConfig,
  resolveBrandTitle,
  type BrandConfig,
} from './brand.js';
import type { StudentIdentityView } from './adapters/auth-contracts.js';
import { RequestError } from './adapters/http.js';
import { fetchStudentIdentity } from './auth-actions.js';
import { captureInviteFromLocation } from './invite-context.js';
import { Icon } from './components/Icon.js';
import { LoginPage } from './pages/LoginPage.js';
import { OpsLogin, OpsConsole } from './pages/OpsPortal.js';
import { StudentGate } from './pages/StudentGate.js';
const CampusWorkspace = lazy(() =>
  import('./pages/CampusWorkspace.js').then((m) => ({ default: m.CampusWorkspace })),
);

type StudentGateState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'error'; message: string }
  | { phase: 'verified'; identity: StudentIdentityView }
  | { phase: 'gated'; identity: StudentIdentityView };

function readTheme(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

type Theme = 'light' | 'dark';
function LoginTheme({ theme, select }: { theme: Theme; select: (value: Theme) => void }) {
  return (
    <div className="login-theme">
      {(['light', 'dark'] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-label={COPY.theme[value].switchLabel}
          title={COPY.theme[value].label}
          aria-pressed={theme === value}
          onClick={() => select(value)}
        >
          <Icon name={value === 'light' ? 'sun' : 'moon'} />
        </button>
      ))}
    </div>
  );
}

export function App() {
  const path = location.pathname;
  const ops = /^\/ops(?:\/|$)/.test(path);
  const [session, setSession] = useState<SessionState>({ phase: 'checking' });
  const [attempt, setAttempt] = useState(0);
  const [logout, setLogout] = useState<'idle' | 'pending' | 'failed'>('idle');
  const [brand, setBrand] = useState<BrandConfig>(() => loadBrandConfig());
  const [studentGate, setStudentGate] = useState<StudentGateState>({ phase: 'idle' });
  const [identityAttempt, setIdentityAttempt] = useState(0);
  const key = ops ? 'ops_theme' : 'campus_theme';
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = readTheme(key);
    if (saved === 'light' || saved === 'dark') return saved;
    if (!ops && (brand.themeMode === 'light' || brand.themeMode === 'dark')) {
      return brand.themeMode;
    }
    return ops ? 'dark' : 'light';
  });

  useEffect(() => {
    captureInviteFromLocation();
  }, []);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(key, theme);
    } catch {
      /* session-only preference */
      return;
    }
  }, [theme, key]);
  useLayoutEffect(() => {
    applyBrandVisuals(brand);
  }, [brand]);
  useEffect(() => {
    const onBrandChange = () => {
      const nextBrand = loadBrandConfig();
      setBrand(nextBrand);
      if (!ops) {
        if (nextBrand.themeMode === 'light' || nextBrand.themeMode === 'dark') {
          setTheme(nextBrand.themeMode);
        } else if (!isBrandCustomized(nextBrand)) {
          setTheme('light');
        }
      }
    };
    window.addEventListener(BRAND_CHANGE_EVENT, onBrandChange);
    return () => window.removeEventListener(BRAND_CHANGE_EVENT, onBrandChange);
  }, [ops]);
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
    if (!ready || route.page !== 'campus' || !user || user.role !== 'STUDENT') {
      setStudentGate({ phase: 'idle' });
      return;
    }
    const controller = new AbortController();
    setStudentGate((prev) => (prev.phase === 'gated' ? prev : { phase: 'checking' }));
    void fetchStudentIdentity(controller.signal)
      .then((identity) => {
        if (controller.signal.aborted) return;
        if (identity.status === 'VERIFIED') {
          if (user.account.startsWith('~pending:')) {
            setSession({ phase: 'checking' });
            setAttempt((n) => n + 1);
            return;
          }
          setStudentGate({ phase: 'verified', identity });
        } else {
          setStudentGate({ phase: 'gated', identity });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (
          err instanceof RequestError &&
          (err.status === 401 || err.code === 'ACCOUNT_DISABLED')
        ) {
          setSession({ phase: 'checking' });
          setAttempt((n) => n + 1);
          return;
        }
        setStudentGate({
          phase: 'error',
          message: COPY.campus.studentGate.identityLoadFailed,
        });
      });
    return () => controller.abort();
  }, [ready, route.page, user, identityAttempt]);

  useEffect(() => {
    if (ready && route.redirect) location.replace(route.redirect);
  }, [ready, route.redirect]);
  useEffect(() => {
    document.title = resolveBrandTitle(brand, { ops, path });
  }, [brand, ops, path]);

  function authenticated(nextUser: SessionUser) {
    clearWorkspace();
    setSession({ phase: 'authenticated', user: nextUser });
  }
  async function signOut() {
    if (logout === 'pending') return;
    setLogout('pending');
    if (await endSession()) {
      clearWorkspace();
      setLogout('idle');
      setStudentGate({ phase: 'idle' });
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
  const hasBackgroundImage = Boolean(brand.backgroundUrl);
  const frameClass = hasBackgroundImage ? 'app-frame has-bg-image' : 'app-frame';
  const frameStyle = hasBackgroundImage
    ? {
        backgroundImage: `linear-gradient(180deg, var(--sky), transparent 24%), var(--veil), url("${brand.backgroundUrl}")`,
      }
    : undefined;
  const smsLoginEnabled = isSmsLoginEnabled(brand);
  if (ready && route.page === 'campus' && user) {
    if (user.role === 'STUDENT') {
      if (studentGate.phase === 'idle' || studentGate.phase === 'checking') {
        return (
          <div className={frameClass} style={frameStyle}>
            <main className="login-stage">
              <section className="login-panel session-panel" role="status">
                <p>{COPY.campus.studentGate.checkingIdentity}</p>
              </section>
            </main>
          </div>
        );
      }
      if (studentGate.phase === 'error') {
        return (
          <div className={frameClass} style={frameStyle}>
            <main className="login-stage">
              <section className="login-panel session-panel" role="alert">
                <p>{studentGate.message}</p>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => setIdentityAttempt((n) => n + 1)}
                >
                  {COPY.login.session.retry}
                </button>
                <div className="auth-mode-links">
                  <button type="button" className="text-link-button" onClick={signOut}>
                    {COPY.login.session.logout}
                  </button>
                </div>
              </section>
            </main>
          </div>
        );
      }
      if (studentGate.phase === 'gated') {
        return (
          <>
            {logoutError}
            <StudentGate
              user={user}
              brand={brand}
              identity={studentGate.identity}
              refreshing={false}
              themeNext={next}
              onToggleTheme={() => setTheme(next)}
              onRefreshIdentity={() => setIdentityAttempt((n) => n + 1)}
              onIdentityUpdated={(nextIdentity) => {
                if (nextIdentity.status === 'VERIFIED') {
                  setStudentGate({ phase: 'verified', identity: nextIdentity });
                } else {
                  setStudentGate({ phase: 'gated', identity: nextIdentity });
                }
              }}
              onLogout={signOut}
              onExpired={restore}
            />
          </>
        );
      }
    }
    return (
      <>
        {logoutError}
        <Suspense fallback={waiting}>
          <CampusWorkspace
            brand={brand}
            user={user}
            studentIdentity={studentGate.phase === 'verified' ? studentGate.identity : null}
            onLogout={signOut}
            onExpired={restore}
            onTheme={() => setTheme(next)}
          />
        </Suspense>
      </>
    );
  }
  return (
    <div className={frameClass} style={frameStyle}>
      <header className="app-bar">
        <div className="brand">
          <BrandLockup alt={brand.schoolName} logoUrl={brand.logoUrl} className="brand-logo" />
          <span className="brand-divider" aria-hidden="true" />
          <strong>
            {[brand.schoolName, brand.productName || COPY.brand.product]
              .filter(Boolean)
              .join(' · ')}
          </strong>
        </div>
        <LoginTheme theme={theme} select={setTheme} />
      </header>
      <main className="login-stage">
        {ready && route.page === 'login' ? (
          <LoginPage onAuthenticated={authenticated} smsLoginEnabled={smsLoginEnabled} />
        ) : (
          waiting
        )}
      </main>
    </div>
  );
}
