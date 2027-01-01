import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import '../src/pages/OverviewPage';
import '../src/pages/IncidentsPage';
import '../src/pages/MonitorDetailsPage';
import '../src/pages/SettingsPage';
import type { Incident, MonitorDetail, User } from '../src/services/types';

const first: User = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'First owner', email: 'first@example.test' };
const second: User = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Second owner', email: 'second@example.test' };
const selectedId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const otherId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const incidentId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const date = '2026-06-01T11:00:00.000Z';
const monitor: MonitorDetail = {
  id: selectedId, name: 'Gateway', url: 'https://example.test/health', status: 'ACTIVE', health: 'HEALTHY', isStale: false,
  priority: 'STANDARD', lastCheckAt: null, nextCheckAt: null, schedulingMode: 'ADAPTIVE', latencyThresholdMs: 500,
  notificationsEnabled: true,
};
const incident: Incident = { id: incidentId, monitorId: selectedId, state: 'OPEN', cause: 'TIMEOUT',
  firstFailureAt: date, confirmedAt: date, recoveryStartedAt: null, resolvedAt: null };
const list = (data: unknown[]) => json({ data, meta: { page: 1, limit: 20, hasNext: false } });
const history = () => data({ from: date, to: date, buckets: [] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const data = (value: unknown) => json({ data: value });
const overview = (count: number) => data({ to: date, activeMonitorCount: count, openIncidentCount: 0,
  metrics: { completedChecks: 0, gapCount: 0, p95Ms: null, successRatePct: null } });
const unauthorized = () => json({ error: { code: 'UNAUTHENTICATED' } }, 401);
const requests = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
let visibility: DocumentVisibilityState;

class TestSource extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: TestSource[] = [];
  readyState = TestSource.CONNECTING;
  close = vi.fn(() => { this.readyState = TestSource.CLOSED; });

  constructor(readonly url: string) {
    super();
    TestSource.instances.push(this);
  }

  open() {
    this.readyState = TestSource.OPEN;
    this.dispatchEvent(new Event('open'));
    this.refresh(null);
  }

  refresh(id: string | null) {
    this.dispatchEvent(new MessageEvent('refresh', { data: JSON.stringify({ monitorId: id }) }));
  }

  fail(state = TestSource.CONNECTING) {
    this.readyState = state;
    this.dispatchEvent(new Event('error'));
  }
}

const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const calls = (prefix: string) => requests.mock.calls.filter(([path]) => path.startsWith(`/api/v1${prefix}`));

function setup(route = '/', override?: (path: string, options?: RequestInit) => Response | Promise<Response> | undefined) {
  window.history.replaceState(null, '', route);
  requests.mockImplementation(async (path, options) => {
    const custom = override?.(path, options);
    if (custom) return custom;
    switch (path.split('?')[0]) {
      case '/api/v1/auth/me': return data(first);
      case '/api/v1/analytics/overview': return overview(1);
      case '/api/v1/incidents': return list([]);
      case `/api/v1/incidents/${incidentId}`: return data({ ...incident, events: [] });
      case '/api/v1/monitors': return list([monitor]);
      case `/api/v1/monitors/${selectedId}`: return data(monitor);
      case `/api/v1/monitors/${selectedId}/checks`: return list([]);
      case `/api/v1/monitors/${selectedId}/analytics`: return history();
      case '/api/v1/auth/logout': return new Response(null, { status: 204 });
      default: throw new Error('Unexpected request');
    }
  });
  return render(<StrictMode><App /></StrictMode>);
}

async function connect() {
  await tick();
  const source = TestSource.instances.at(-1)!;
  act(() => source.open());
  await tick(300);
  // Flush the lazy route after the session and connection timers complete.
  await tick(350);
  return source;
}

beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  TestSource.instances = [];
  localStorage.clear();
  requests.mockReset();
  vi.stubGlobal('fetch', requests);
  vi.stubGlobal('EventSource', TestSource);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('authenticated live updates', () => {
  it('uses one stream across StrictMode and navigation and closes it on logout', async () => {
    setup('/settings');
    const source = await connect();
    expect(TestSource.instances).toHaveLength(1);
    expect(source.url).toBe('/api/v1/events');
    fireEvent.click(screen.getByRole('link', { name: 'Incidents' }));
    await tick(350);
    expect(screen.getByRole('heading', { name: 'Incidents' })).toBeTruthy();
    expect(TestSource.instances).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await tick();
    expect(source.close).toHaveBeenCalledOnce();
    expect(screen.getByRole('heading', { name: 'Sign in to Pulse' })).toBeTruthy();
    const before = calls('/incidents').length;
    source.refresh(null);
    await tick(65_000);
    expect(calls('/incidents')).toHaveLength(before);
  });

  it('coalesces targeted events without postponing the window and refreshes only matching histories', async () => {
    setup();
    const source = await connect();
    for (const route of ['/analytics/overview', '/monitors?', '/incidents?', `/monitors/${selectedId}/analytics`]) {
      expect(calls(route)).toHaveLength(1);
    }
    source.dispatchEvent(new MessageEvent('refresh', { data: '{invalid' }));
    source.refresh('invalid-uuid');
    source.dispatchEvent(new MessageEvent('refresh', { data: '{}' }));
    await tick(350);
    expect(calls('/analytics/overview')).toHaveLength(1);
    source.refresh(otherId);
    await tick(200);
    source.refresh(otherId);
    await tick(100);
    expect(calls('/analytics/overview')).toHaveLength(2);
    expect(calls('/monitors?')).toHaveLength(2);
    expect(calls(`/monitors/${selectedId}/analytics`)).toHaveLength(1);
    source.refresh(selectedId);
    source.refresh(null);
    await tick(300);
    expect(calls('/analytics/overview')).toHaveLength(3);
    expect(calls(`/monitors/${selectedId}/analytics`)).toHaveLength(2);
  });

  it('queues one follow-up for a slow resource and keeps its last good data through a network error', async () => {
    let finish: (response: Response) => void = () => {};
    let runs = 0;
    setup('/', (path) => {
      if (!path.startsWith('/api/v1/analytics/overview')) return;
      runs++;
      if (runs === 2) return new Promise((resolve) => { finish = resolve; });
      if (runs === 3) return Promise.reject(new Error('temporary reset'));
      return overview(runs);
    });
    const source = await connect();
    source.refresh(otherId);
    await tick(350);
    expect(runs).toBe(2);
    source.refresh(otherId);
    await tick(350);
    source.refresh(otherId);
    await tick(350);
    expect(runs).toBe(2);
    expect(screen.getByText('1 active monitor')).toBeTruthy();
    finish(overview(2));
    await tick();
    expect(runs).toBe(3);
    expect(screen.getByText('2 active monitors')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Could not reach Pulse');
  });

  it('uses native reconnect while connecting, bounds probes, and refreshes after reconnect', async () => {
    let networkFailure = false;
    setup('/incidents', (path) => path === '/api/v1/auth/me' && networkFailure
      ? Promise.reject(new Error('temporary reset')) : undefined);
    const source = await connect();
    networkFailure = true;
    const before = calls('/auth/me').length;
    source.fail();
    source.fail();
    await tick(350);
    expect(calls('/auth/me')).toHaveLength(before + 1);
    expect(screen.getByText('Reconnecting live updates…')).toBeTruthy();
    expect(TestSource.instances).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Incidents' })).toBeTruthy();
    const reads = calls('/incidents').length;
    act(() => source.open());
    await tick(300);
    expect(calls('/incidents')).toHaveLength(reads + 1);
    source.fail(TestSource.CLOSED);
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(source.close).toHaveBeenCalledOnce();
    expect(TestSource.instances).toHaveLength(2);
  });

  it('clears the session when a stream error confirms expiry', async () => {
    let expired = false;
    setup('/settings', (path) => path === '/api/v1/auth/me' && expired ? unauthorized() : undefined);
    const source = await connect();
    expired = true;
    source.fail(TestSource.CLOSED);
    await tick();
    expect(screen.getByText('Your session ended. Sign in again to continue.')).toBeTruthy();
    expect(source.close).toHaveBeenCalledOnce();
    expect(window.location.pathname).toBe('/login');
  });

  it('closes the stream after a successful password change', async () => {
    setup('/settings', (path) => path === '/api/v1/auth/password' ? new Response(null, { status: 204 }) : undefined);
    const source = await connect();
    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'old-fixture-password' } });
    fireEvent.change(screen.getByLabelText('New password', { exact: true }), { target: { value: 'new-fixture-password' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'new-fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
    await tick();
    expect(screen.getByText('Password changed. Sign in with your new password.')).toBeTruthy();
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('reconciles every minute while visible and when returning to a stale tab', async () => {
    setup('/incidents');
    const source = await connect();
    const before = calls('/incidents').length;
    await tick(60_000);
    expect(calls('/incidents')).toHaveLength(before + 1);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    source.refresh(selectedId);
    await tick(65_000);
    expect(calls('/incidents')).toHaveLength(before + 1);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(300);
    expect(calls('/incidents')).toHaveLength(before + 2);
  });

  it('keeps a monitor draft mounted during targeted and account-wide refreshes', async () => {
    let name = monitor.name;
    setup(`/monitors/${selectedId}`, (path) => path === `/api/v1/monitors/${selectedId}` ? data({ ...monitor, name }) : undefined);
    const source = await connect();
    fireEvent.click(screen.getByRole('button', { name: 'Edit settings' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Unsaved monitor name' } });
    name = 'Server name after update';
    const reads = calls(`/monitors/${selectedId}`).length;
    source.refresh(null);
    source.refresh(selectedId);
    await tick(350);
    expect(screen.getByRole('heading', { name })).toBeTruthy();
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Unsaved monitor name');
    expect(calls(`/monitors/${selectedId}`).length).toBeGreaterThan(reads);
    expect(requests.mock.calls.some(([, options]) => options?.method === 'PATCH')).toBe(false);
  });

  it('aborts old reads on logout and ignores their replies after another owner signs in', async () => {
    let old: (value: Response) => void = () => {};
    let oldSignal: AbortSignal | null | undefined;
    let signedIn = first;
    setup('/', (path, options) => {
      if (path === '/api/v1/auth/login') { signedIn = second; return data(second); }
      if (path.startsWith('/api/v1/analytics/overview') && signedIn === first) {
        oldSignal = options?.signal;
        return new Promise((resolve) => { old = resolve; });
      }
      if (path.startsWith('/api/v1/analytics/overview')) return overview(7);
    });
    const stream = await connect();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await tick();
    expect(oldSignal?.aborted).toBe(true);
    expect(stream.close).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: second.email } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'fixture-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick(350);
    expect(screen.getByText('7 active monitors')).toBeTruthy();
    old(overview(99));
    await tick(350);
    expect(screen.queryByText('99 active monitors')).toBeNull();
    expect(TestSource.instances).toHaveLength(2);
  });
});
