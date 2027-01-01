import { useState, type FormEvent } from 'react';
import { COPY, LoginResponseSchema, type SessionUser } from '@campus-ai/shared';
import { SingleSchoolLoginSchema } from '../adapters/auth-contracts.js';
import { api, errorText, RequestError } from '../adapters/http.js';
const c = COPY.ops;
export function OpsLogin({ onAuthenticated }: { onAuthenticated: (user: SessionUser) => void }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [visible, setVisible] = useState(false);
  const toggle = COPY.login.passwordVisibility[visible ? 'hide' : 'show'];
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    const request = SingleSchoolLoginSchema.safeParse({
      account: String(data.get('account') ?? '').trim(),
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
        <div className="ops-password">
          <label htmlFor="ops-password">{c.password}</label>
          <input
            id="ops-password"
            type={visible ? 'text' : 'password'}
            name="password"
            autoComplete="current-password"
            placeholder={COPY.login.fields.password.placeholder}
            required
          />
          <button type="button" aria-label={toggle.ariaLabel} onClick={() => setVisible(!visible)}>
            {toggle.label}
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        <button className="ops-primary" disabled={busy}>
          {busy ? COPY.login.submitting : COPY.login.submit}
        </button>
      </form>
    </main>
  );
}
