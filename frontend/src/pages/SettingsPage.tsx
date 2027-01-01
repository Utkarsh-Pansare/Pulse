import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, errorMessage, send } from '../services/api';
import type { Data, User } from '../services/types';

export function SettingsPage({ user, onUpdated, onExpired, onPasswordChanged }: {
  user: User; onUpdated: (user: User) => void; onExpired: () => void; onPasswordChanged: () => void;
}) {
  const [name, setName] = useState(user.name);
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [form, setForm] = useState<'name' | 'password'>();
  const [profileError, setProfileError] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [saved, setSaved] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function save(event: FormEvent<HTMLFormElement>, kind: 'name' | 'password') {
    event.preventDefault();
    if (request.current) return;
    const trimmed = name.trim();
    if (kind === 'name') {
      setSaved(false);
      setProfileError('');
      if (!trimmed || [...trimmed].length > 100 || trimmed.includes('\0')) {
        setProfileError('Enter a name with 1 to 100 characters.');
        return;
      }
    } else {
      setPasswordError('');
      if (!current || [...current].length > 128) {
        setPasswordError('Enter your current password.');
        return;
      }
      if ([...password].length < 12 || [...password].length > 128) {
        setPasswordError('Use 12 to 128 characters for your new password.');
        return;
      }
      if (password !== confirmation) {
        setPasswordError('New passwords do not match.');
        return;
      }
    }
    const controller = new AbortController();
    request.current = controller;
    setForm(kind);
    try {
      if (kind === 'name') {
        const { body } = await send<Data<User>>('/auth/me', 'PATCH', controller.signal, { name: trimmed });
        if (controller.signal.aborted) return;
        onUpdated(body.data);
        setName(body.data.name);
        setSaved(true);
      } else {
        const { status } = await send<void>('/auth/password', 'POST', controller.signal, { currentPassword: current, newPassword: password });
        if (controller.signal.aborted) return;
        if (status !== 204) throw new ApiError(status, 'Pulse could not confirm the password change.');
        onPasswordChanged();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401 && error.code !== 'INVALID_CREDENTIALS') onExpired();
      else if (kind === 'name') setProfileError(errorMessage(error));
      else setPasswordError(errorMessage(error));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setForm(undefined);
    }
  }

  return <main className="dashboard management-page">
    <div><h1>Settings</h1><p className="subtitle">Manage your profile and password.</p></div>
    <div className="account-settings-grid">
      <section className="panel monitor-panel" aria-labelledby="profile-title">
        <h2 id="profile-title">Profile</h2>
        <form noValidate className="settings-form" onSubmit={(event) => void save(event, 'name')}>
          {saved && <p role="status" className="notice">Display name saved.</p>}
          {profileError && <p role="alert" className="inline-error">{profileError}</p>}
          <div className="field"><label htmlFor="settings-name">Display name</label>
            <input id="settings-name" autoComplete="name" value={name} disabled={form === 'name'} required
              onChange={(event) => { setName(event.target.value); setSaved(false); setProfileError(''); }} /></div>
          <div className="field"><label htmlFor="settings-email">Email</label>
            <input id="settings-email" type="email" autoComplete="username" value={user.email} aria-describedby="email-hint" readOnly />
            <p id="email-hint" className="field-hint">Used to sign in and receive incident email.</p></div>
          <button type="submit" className="control primary" disabled={Boolean(form)}>{form === 'name' ? 'Saving…' : 'Save name'}</button>
        </form>
      </section>
      <section className="panel monitor-panel" aria-labelledby="password-title">
        <h2 id="password-title">Change password</h2>
        <p className="subtitle">Changing your password signs out all sessions.</p>
        <form noValidate className="settings-form" onSubmit={(event) => void save(event, 'password')}>
          {passwordError && <p role="alert" className="inline-error">{passwordError}</p>}
          <div className="field"><label htmlFor="settings-current">Current password</label>
            <input id="settings-current" type="password" autoComplete="current-password" value={current} required
              disabled={form === 'password'} onChange={(event) => setCurrent(event.target.value)} /></div>
          <div className="field"><label htmlFor="settings-password">New password</label>
            <input id="settings-password" type="password" autoComplete="new-password" value={password} required
              aria-describedby="password-hint" disabled={form === 'password'} onChange={(event) => setPassword(event.target.value)} />
            <p id="password-hint" className="field-hint">Use 12 to 128 characters.</p></div>
          <div className="field"><label htmlFor="settings-confirmation">Confirm new password</label>
            <input id="settings-confirmation" type="password" autoComplete="new-password" value={confirmation} required
              disabled={form === 'password'} onChange={(event) => setConfirmation(event.target.value)} /></div>
          <button type="submit" className="control primary" disabled={Boolean(form)}>
            {form === 'password' ? 'Changing…' : 'Change password'}
          </button>
        </form>
      </section>
    </div>
  </main>;
}
