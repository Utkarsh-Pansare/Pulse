import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, submitAuth } from '../services/api';
import type { User } from '../services/types';

type Mode = 'login' | 'register';
type FormFields = { name: string; email: string; password: string };
type FieldErrors = Partial<Record<keyof FormFields, string>>;

type Props = {
  mode: Mode;
  notice: string;
  onSignedIn: (user: User) => void;
  onRegistered: () => void;
  onNavigate: (mode: Mode) => void;
};

function validate(values: FormFields, registering: boolean): FieldErrors {
  const errors: FieldErrors = {};
  if (registering && (!values.name.trim() || [...values.name.trim()].length > 100)) {
    errors.name = 'Enter a name with 1 to 100 characters.';
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(values.email.trim()) || values.email.trim().length > 254) {
    errors.email = 'Enter a valid email address.';
  }
  const length = [...values.password].length;
  if (length < (registering ? 12 : 1) || length > 128) {
    errors.password = registering ? 'Use 12 to 128 characters.' : 'Enter your password.';
  }
  return errors;
}

export function AuthPage({ mode, notice, onSignedIn, onRegistered, onNavigate }: Props) {
  const registering = mode === 'register';
  const alternate = registering ? 'login' : 'register';
  const [values, setValues] = useState<FormFields>({ name: '', email: '', password: '' });
  const [fields, setFields] = useState<FieldErrors>({});
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function update(field: keyof FormFields, value: string) {
    setValues((current) => ({ ...current, [field]: value }));
    setFields((current) => ({ ...current, [field]: undefined }));
    setError('');
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const errors = validate(values, registering);
    setFields(errors);
    setError('');
    const invalid = Object.keys(errors)[0];
    if (invalid) {
      event.currentTarget.querySelector<HTMLInputElement>(`[name="${invalid}"]`)?.focus();
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const { data } = await submitAuth(mode, {
        email: values.email.trim(), password: values.password, ...(registering ? { name: values.name.trim() } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (registering) onRegistered();
      else onSignedIn(data);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && reason.fields) setFields(reason.fields);
      setError(errorMessage(reason));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <main className="auth-main">
      <section className="panel auth-panel" aria-labelledby="auth-title">
        <h1 id="auth-title">{registering ? 'Create your account' : 'Sign in to Pulse'}</h1>
        {notice && <p className="notice" role="status">{notice}</p>}
        {error && <p className="inline-error" role="alert">{error}</p>}
        <form noValidate onSubmit={submit} aria-busy={pending}>
          {registering && <div className="field">
            <label htmlFor="name">Name</label>
            <input id="name" name="name" autoComplete="name" required value={values.name}
              aria-invalid={Boolean(fields.name)} aria-describedby={fields.name ? 'name-error' : undefined}
              onChange={(event) => update('name', event.target.value)} />
            {fields.name && <p id="name-error" className="field-error">{fields.name}</p>}
          </div>}
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" autoComplete="username" required value={values.email}
              aria-invalid={Boolean(fields.email)} aria-describedby={fields.email ? 'email-error' : undefined}
              onChange={(event) => update('email', event.target.value)} />
            {fields.email && <p id="email-error" className="field-error">{fields.email}</p>}
          </div>
          <div className="field">
            <label htmlFor="password">Password</label>
            <input id="password" name="password" type="password" required value={values.password}
              autoComplete={registering ? 'new-password' : 'current-password'} aria-invalid={Boolean(fields.password)}
              aria-describedby={fields.password || registering ? 'password-description' : undefined}
              onChange={(event) => update('password', event.target.value)} />
            {(fields.password || registering) && (
              <p id="password-description" className={fields.password ? 'field-error' : 'field-hint'}>
                {fields.password ?? 'Use 12 to 128 characters.'}
              </p>
            )}
          </div>
          <button type="submit" className="control primary w-full" disabled={pending}>
            {pending ? (registering ? 'Creating account…' : 'Signing in…') : (registering ? 'Create account' : 'Sign in')}
          </button>
        </form>
        <p className="auth-switch">
          {registering ? 'Already have an account?' : 'New to Pulse?'}{' '}
          <a href={`/${alternate}`} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            onNavigate(alternate);
          }}>{registering ? 'Sign in' : 'Create an account'}</a>
        </p>
        <p className="auth-switch"><a data-pulse-link href="/how-it-works">How it works</a></p>
      </section>
    </main>
  );
}
