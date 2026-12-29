import { useRef, useState, type FormEvent } from 'react';
import { COPY, formatCopy, type LoginRequest, type SessionUser } from '@campus-ai/shared';
import { Icon } from '../components/Icon.js';
import { RolePicker, type CampusRole } from '../components/RolePicker.js';
import { submitLogin, validateLogin, type LoginState } from '../login.js';

const pilotCode = 'BFA';
const demoAccounts: Record<CampusRole, string> = {
  SCHOOL_ADMIN: 'ADM01',
  TEACHER: 'T001',
  TA: 'TA01',
  STUDENT: 'S2401',
};
const fields = [
  { name: 'tenantCode', autoComplete: 'off' },
  { name: 'account', autoComplete: 'username' },
  { name: 'password', autoComplete: 'current-password' },
] as const;

export function LoginPage({ onAuthenticated }: { onAuthenticated: (user: SessionUser) => void }) {
  const [role, setRole] = useState<CampusRole>('STUDENT');
  const [values, setValues] = useState<LoginRequest>({
    tenantCode: pilotCode,
    account: '',
    password: '',
  });
  const [state, setState] = useState<LoginState>({ status: 'idle' });
  const [showPassword, setShowPassword] = useState(false);
  const inFlight = useRef(false);
  const busy = state.status === 'submitting';
  const errors = state.status === 'invalid' ? state.errors : {};
  const visibility = COPY.login.passwordVisibility[showPassword ? 'hide' : 'show'];
  const roleName = COPY.roles[role];
  const fieldCopy = {
    ...COPY.login.fields,
    account: COPY.login.identifiers[role === 'STUDENT' ? 'student' : 'staff'],
  };

  function selectRole(next: CampusRole) {
    if (next === role) return;
    setRole(next);
    setValues({ tenantCode: values.tenantCode, account: '', password: '' });
    setShowPassword(false);
    setState({ status: 'idle' });
  }

  function changeField(name: keyof LoginRequest, value: string) {
    const next = { ...values, [name]: value };
    setValues(next);
    if (state.status === 'invalid') {
      const validation = validateLogin(next, fieldCopy);
      setState(validation.status === 'invalid' ? validation : { status: 'idle' });
    } else if (state.status === 'error') {
      setState({ status: 'idle' });
    }
  }

  function fillDemo() {
    setValues({ tenantCode: pilotCode, account: demoAccounts[role], password: 'CampusDemo2026' });
    setShowPassword(false);
    setState({ status: 'idle' });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    inFlight.current = true;
    try {
      const result = await submitLogin(values, () => setState({ status: 'submitting' }), fieldCopy);
      if (result.status === 'authenticated') {
        onAuthenticated(result.user);
        return;
      }
      setState(result);
      if (result.status === 'invalid') {
        const first = fields.find(({ name }) => result.errors[name]?.length);
        const control = first && form.elements.namedItem(first.name);
        if (control instanceof HTMLInputElement) control.focus();
      }
    } finally {
      inFlight.current = false;
    }
  }

  return (
    <>
      <RolePicker role={role} disabled={busy} onSelect={selectRole} />
      <section className="login-panel" id="role-login" aria-labelledby="login-title">
        <div className="panel-heading" aria-live="polite" aria-atomic="true">
          <span className="role-emblem">
            <Icon name={role} />
          </span>
          <h2 id="login-title">{formatCopy(COPY.login.title, { role: roleName })}</h2>
        </div>
        <form noValidate onSubmit={handleSubmit} aria-busy={busy}>
          <fieldset className="login-fields" disabled={busy}>
            {fields.map(({ name, autoComplete }) => (
              <div className="field" key={name}>
                <label htmlFor={name}>{fieldCopy[name].label}</label>
                <div className={name === 'password' ? 'password-input' : undefined}>
                  <input
                    id={name}
                    name={name}
                    type={name === 'password' && !showPassword ? 'password' : 'text'}
                    autoComplete={autoComplete}
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    value={values[name]}
                    placeholder={fieldCopy[name].placeholder}
                    aria-invalid={Boolean(errors[name])}
                    aria-describedby={errors[name] ? `${name}-error` : undefined}
                    onChange={(event) => changeField(name, event.target.value)}
                  />
                  {name === 'password' && (
                    <button
                      className="visibility-button"
                      type="button"
                      aria-label={visibility.ariaLabel}
                      title={visibility.ariaLabel}
                      onClick={() => setShowPassword(!showPassword)}
                    >
                      <Icon name={showPassword ? 'eyeOff' : 'eye'} />
                    </button>
                  )}
                </div>
                {errors[name] && (
                  <p className="field-error" id={`${name}-error`}>
                    {errors[name][0]}
                  </p>
                )}
              </div>
            ))}
          </fieldset>
          {state.status === 'error' && (
            <p className="login-error" role="alert">
              {state.message}
            </p>
          )}
          <button type="submit" className="primary-button" disabled={busy}>
            {busy ? COPY.login.submitting : COPY.login.submit}
          </button>
        </form>
        {import.meta.env.VITE_CAS_DEMO === '1' && (
          <div className="demo-action">
            <button type="button" className="demo-button" disabled={busy} onClick={fillDemo}>
              <Icon name="key" />
              {formatCopy(COPY.login.demo.fill, { role: roleName })}
            </button>
          </div>
        )}
      </section>
    </>
  );
}
