import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import '../src/pages/SettingsPage';

const user = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fixture Operator', email: 'owner@example.test' };
const requests = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(response: () => Response = () => new Response(null, { status: 204 })) {
  history.replaceState(null, '', '/settings');
  requests.mockImplementation(async (path, init) => {
    if (path === '/api/v1/auth/me') {
      return json({ data: init?.method === 'PATCH' ? { ...user, ...JSON.parse(String(init.body)) } : user });
    }
    if (path === '/api/v1/auth/password') return response();
    throw new Error('Unexpected request');
  });
  render(<App />);
}

function enterPasswords(current: string, next: string, confirmation = next) {
  fireEvent.change(screen.getByLabelText('Current password'), { target: { value: current } });
  fireEvent.change(screen.getByLabelText('New password', { exact: true }), { target: { value: next } });
  fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: confirmation } });
  fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
}

beforeEach(() => {
  localStorage.clear();
  requests.mockReset();
  vi.stubGlobal('fetch', requests);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('account settings', () => {
  it('uses shared account data, keeps email read-only and updates only the trimmed name', async () => {
    setup();
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.getByLabelText('Email')).toHaveProperty('readOnly', true);
    expect(requests.mock.calls).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: '  Updated owner  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await screen.findByRole('status');
    expect(screen.getByText('Updated owner', { selector: '.account-name' })).toBeTruthy();
    expect(requests.mock.calls[1]).toMatchObject(['/api/v1/auth/me', { method: 'PATCH', body: '{"name":"Updated owner"}' }]);
  });

  it('validates password length and confirmation before sending a request', async () => {
    setup();
    await screen.findByRole('heading', { name: 'Settings' });
    enterPasswords('fixture', 'short');
    expect(screen.getByRole('alert').textContent).toContain('12 to 128');
    enterPasswords('fixture', 'longer-fixture-password', 'a-different-password');
    expect(screen.getByRole('alert').textContent).toContain('do not match');
    expect(requests.mock.calls).toHaveLength(1);
  });

  it('shows wrong credentials locally and keeps the session, then treats UNAUTHENTICATED as expiry', async () => {
    let count = 0;
    setup(() => ++count === 1 ? json({ error: { code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' } }, 401)
      : json({ error: { code: 'UNAUTHENTICATED' } }, 401));
    await screen.findByRole('heading', { name: 'Settings' });
    enterPasswords('wrong', 'another-fixture-password');
    expect((await screen.findByRole('alert')).textContent).toBe('Current password is incorrect.');
    expect(location.pathname).toBe('/settings');
    enterPasswords('fixture', 'another-fixture-password');
    await screen.findByText('Your session ended. Sign in again to continue.');
    expect(location.pathname).toBe('/login');
  });

  it('sends only the two exact passwords and clears private state on a bodyless 204', async () => {
    setup();
    await screen.findByRole('heading', { name: 'Settings' });
    enterPasswords('old fixture', '  new fixture password  ');
    await screen.findByText('Password changed. Sign in with your new password.');
    expect(JSON.parse(String(requests.mock.calls[1][1]?.body))).toEqual({ currentPassword: 'old fixture', newPassword: '  new fixture password  ' });
    expect(screen.queryByRole('heading', { name: 'Settings' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).toBeNull();
    expect(location.pathname).toBe('/login');
  });
});
