import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { MetricHelp, MetricHelpProvider } from '../src/components/MetricHelp';
import { ThemeToggle } from '../src/components/ThemeToggle';
// Load the dashboard module before interaction waits so they measure the app flow.
import '../src/pages/OverviewPage';
import type { Monitor, Overview } from '../src/services/types';

const user = { name: 'Fixture Operator', email: 'operator@example.test' };
const monitorA: Monitor = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Monitor A', status: 'ACTIVE', health: 'HEALTHY',
  priority: 'STANDARD', isStale: false, lastCheckAt: null, nextCheckAt: null,
};
const monitorB: Monitor = { ...monitorA, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Monitor B' };
const from = '2026-06-01T09:00:00.000Z';
const to = '2026-06-02T09:00:00.000Z';
const overview: Overview = {
  to, activeMonitorCount: 0, openIncidentCount: 0,
  metrics: { completedChecks: 0, gapCount: 0, p95Ms: null, successRatePct: null },
};

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const data = (value: unknown, status = 200) => reply({ data: value }, status);
const unauthenticated = () => reply({ error: { code: 'UNAUTHENTICATED', message: 'Sign in to continue.' } }, 401);
const emptyList = () => reply({ data: [], meta: { page: 1, limit: 5, hasNext: false } });
const emptyHistory = () => data({ from, to, buckets: [] });
const fixturePath = (url: string) => new URL(url, location.href).pathname;
const fetchRequests = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

function systemTheme(dark: boolean) {
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
    matches: dark, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
}

function setupApi(custom?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  fetchRequests.mockImplementation(async (url, init) => {
    const override = custom?.(url, init);
    if (override) return override;
    switch (fixturePath(url)) {
      case '/api/v1/auth/me': return data(user);
      case '/api/v1/analytics/overview': return data(overview);
      case '/api/v1/incidents':
      case '/api/v1/monitors': return emptyList();
      default: throw new Error(`Unexpected request to ${fixturePath(url)}`);
    }
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  systemTheme(false);
  fetchRequests.mockReset();
  vi.stubGlobal('fetch', fetchRequests);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Pulse overview flow', () => {
  it('treats a missing startup session as ordinarily signed out', async () => {
    setupApi((url) => fixturePath(url) === '/api/v1/auth/me' ? unauthenticated() : undefined);
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Sign in to Pulse' })).toBeTruthy();
    await waitFor(() => expect(location.pathname).toBe('/login'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchRequests).toHaveBeenCalledTimes(1);
  });

  it('registers before a separate cookie sign-in, refreshes and signs out without a body', async () => {
    window.history.replaceState(null, '', '/register');
    let signedIn = false;
    setupApi((url) => {
      switch (fixturePath(url)) {
        case '/api/v1/auth/me': return signedIn ? data(user) : unauthenticated();
        case '/api/v1/auth/register': return data(user, 201);
        case '/api/v1/auth/login': signedIn = true; return data(user);
        case '/api/v1/auth/logout': signedIn = false; return new Response(null, { status: 204 });
        default: return undefined;
      }
    });
    render(<App />);
    await screen.findByRole('heading', { name: 'Create your account' });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText('Use 12 to 128 characters.')).toBeTruthy();
    expect(fetchRequests).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: user.name } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: user.email } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Account created. Sign in to continue.')).toBeTruthy();
    expect(fetchRequests.mock.calls.filter(([url]) => url === '/api/v1/auth/login')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: user.email } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('heading', { name: 'Overview' });
    expect(fetchRequests.mock.calls.find(([url]) => url === '/api/v1/auth/login')?.[1]?.credentials).toBe('same-origin');
    await screen.findByText('No monitors yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(fetchRequests.mock.calls.filter(([url]) => url.startsWith('/api/v1/analytics/overview'))).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in to Pulse' });
    const logout = fetchRequests.mock.calls.find(([url]) => url.endsWith('/auth/logout'))?.[1];
    expect(logout).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(logout?.body).toBeUndefined();
    act(() => {
      window.history.pushState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() => expect(location.pathname).toBe('/login'));
    expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
  });

  it('shows invalid credentials on the form without an expired-session notice', async () => {
    setupApi((url) => fixturePath(url) === '/api/v1/auth/me' ? unauthenticated() : reply({
      error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect.' },
    }, 401));
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in to Pulse' });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: user.email } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'incorrect' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Email or password is incorrect.');
    expect(screen.queryByText(/session ended/i)).toBeNull();
  });

  it('renders empty data, distinguishes zero and null, and skips monitor history', async () => {
    setupApi();
    render(<App />);
    await screen.findByText('No monitors yet.');
    expect(await screen.findByText('No open incidents.')).toBeTruthy();
    const metric = (name: string) => within(screen.getByRole('button', { name }).closest('.metric')! as HTMLElement);
    expect(metric('Check success').getByText('—')).toBeTruthy();
    expect(metric('p95 latency').getByText('—')).toBeTruthy();
    expect(metric('Completed checks').getByText('0')).toBeTruthy();
    expect(metric('Coverage gaps').getByText('0')).toBeTruthy();
    expect(fetchRequests.mock.calls.some(([url]) => /\/monitors\/[^/]+\/analytics/.test(url))).toBe(false);
  });

  it('cancels late history, keeps paged selection local, and leaves overview totals alone', async () => {
    let resolveFirst: (response: Response) => void = () => {};
    const first = new Promise<Response>((resolve) => { resolveFirst = resolve; });
    setupApi((url) => {
      const parsed = new URL(url, location.href);
      if (parsed.pathname.endsWith('/monitors')) {
        const page = Number(parsed.searchParams.get('page'));
        return reply({ data: page === 1 ? [monitorA, monitorB] : [], meta: { page, limit: 5, hasNext: page === 1 } });
      }
      if (url.includes(monitorA.id)) return first;
      if (url.includes(monitorB.id)) return emptyHistory();
    });
    render(<App />);
    const row = await screen.findByRole('button', { name: monitorB.name });
    await waitFor(() => expect(fetchRequests.mock.calls.some(([url]) => url.includes(monitorA.id))).toBe(true));
    fireEvent.click(row);
    expect(await screen.findByText('No latency observations in this window.')).toBeTruthy();
    const request = fetchRequests.mock.calls.find(([url]) => url.includes(monitorA.id));
    expect(request?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      resolveFirst(data({ from, to, buckets: [{ from, to, metrics: { p50Ms: 4, p95Ms: 11 } }] }));
    });
    expect((screen.getByRole('combobox', { name: 'Chart monitor' }) as HTMLSelectElement).value).toBe(monitorB.id);
    expect(screen.getByText('No latency observations in this window.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('No monitors on this page.');
    expect(fetchRequests.mock.calls.filter(([url]) => url.includes('/analytics/overview'))).toHaveLength(1);
    expect(fetchRequests.mock.calls.filter(([url]) => /\/monitors\/[^/]+\/analytics/.test(url))).toHaveLength(2);
  });

  it('clears the dashboard and cancels protected reads when a session expires', async () => {
    let expired = false;
    let pendingMonitors: AbortSignal | null | undefined;
    setupApi((url, init) => {
      if (!expired) return;
      if (url.includes('/analytics/overview')) return unauthenticated();
      if (url.includes('/monitors?')) {
        pendingMonitors = init?.signal;
        return new Promise<Response>(() => {});
      }
    });
    render(<App />);
    await screen.findByText('No monitors yet.');
    expired = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByText('Your session ended. Sign in again to continue.');
    expect(pendingMonitors?.aborted).toBe(true);
    expect(screen.queryByRole('heading', { name: 'Overview' })).toBeNull();
    expect(location.pathname).toBe('/login');
  });

  it('keeps other dashboard panels usable when an overview request fails and retries that request', async () => {
    let fails = true;
    setupApi((url) => {
      if (fails && url.includes('/analytics/overview')) return Promise.reject(new Error('offline'));
    });
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not reach Pulse/);
    await screen.findByText('No monitors yet.');
    fails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('0 active monitors');
  });
});

describe('theme and contextual help', () => {
  it('follows system preference then remembers an explicit choice on remount', async () => {
    systemTheme(true);
    const screenTheme = render(<ThemeToggle />);
    expect(document.documentElement.dataset.theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(localStorage.getItem('pulse.theme')).toBe('light');
    screenTheme.unmount();
    render(<ThemeToggle />);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByRole('button', { name: 'Switch to dark mode' })).toBeTruthy();
  });

  it('keeps help open across hover, pins and dismisses it, and leaves focus on Escape', async () => {
    render(<MetricHelpProvider>
      <MetricHelp text="First help.">First</MetricHelp>
      <MetricHelp text="Second help.">Second</MetricHelp>
      <button type="button">Outside</button>
    </MetricHelpProvider>);
    const first = screen.getByRole('button', { name: 'First' });
    const second = screen.getByRole('button', { name: 'Second' });
    fireEvent.pointerEnter(first, { pointerType: 'mouse' });
    const portal = screen.getByRole('tooltip');
    fireEvent.pointerLeave(first);
    fireEvent.pointerEnter(portal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(portal.textContent).toBe('First help.');
    expect(first.getAttribute('aria-describedby')).toBe(portal.id);
    fireEvent.click(first);
    fireEvent.pointerLeave(first);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.click(first);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => second.focus());
    expect(screen.getByRole('tooltip').textContent).toBe('Second help.');
    expect(screen.getByRole('tooltip').id).not.toBe(portal.id);
    fireEvent.keyDown(second, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(document.activeElement).toBe(second);
    fireEvent.click(second);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(second);
    act(() => screen.getByRole('button', { name: 'Outside' }).focus());
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('portals help out of the table and keeps it within a narrow viewport', () => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 780);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tooltip') return new DOMRect(0, 0, 280, 60);
      return new DOMRect(352, 745, 30, 25);
    });
    render(<MetricHelpProvider><div className="table-scroll"><MetricHelp text="Edge help.">Last check</MetricHelp></div></MetricHelpProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Last check' }));
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip.style.left).toBe('98px');
    expect(tooltip.style.top).toBe('679px');
  });
});
