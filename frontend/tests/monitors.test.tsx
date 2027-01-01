import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import '../src/pages/MonitorsPage';
import '../src/pages/MonitorDetailsPage';
import '../src/pages/OverviewPage';
import type { MonitorDetail } from '../src/services/types';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const fixture: MonitorDetail = {
  id, name: 'Gateway', url: 'https://example.test/health', priority: 'STANDARD', status: 'ACTIVE',
  health: 'HEALTHY', lastCheckAt: null, nextCheckAt: null, isStale: true,
  schedulingMode: 'ADAPTIVE', latencyThresholdMs: 500, notificationsEnabled: true,
};
const detail = `/api/v1/monitors/${id}`;
const requests = vi.fn<(url: string, input?: RequestInit) => Promise<Response>>();
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const data = (body: unknown, status = 200) => reply({ data: body }, status);
const list = (body: unknown[], page: number, hasNext = false) => reply({ data: body, meta: { page, limit: 20, hasNext } });

function setup(path: string, override?: (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined) {
  history.replaceState(null, '', path);
  requests.mockImplementation(async (path, init) => {
    const url = new URL(path, location.href);
    const custom = override?.(url, init);
    if (custom) return custom;
    switch (url.pathname) {
      case '/api/v1/auth/me': return data({ name: 'Tester', email: 'owner@example.test' });
      case '/api/v1/analytics/overview': return data({ activeMonitorCount: 1, openIncidentCount: 0, to: '2026-06-02T00:00:00Z',
        metrics: { successRatePct: null, completedChecks: 0, p95Ms: null, gapCount: 0 } });
      case '/api/v1/incidents': return list([], 1);
      case '/api/v1/monitors': return list([fixture], Number(url.searchParams.get('page')));
      case detail: return data(fixture);
      case `${detail}/analytics`: return data({ from: '2026-06-01T00:00:00Z', to: '2026-06-02T00:00:00Z', buckets: [] });
      case `${detail}/checks`: return list([], Number(url.searchParams.get('page')));
      default: throw new Error(`Unexpected request to ${url.pathname}`);
    }
  });
  render(<App />);
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  requests.mockReset();
  vi.stubGlobal('fetch', requests);
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
    matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('monitor management', () => {
  it('validates the creation form, previews timing, and opens the confirmed monitor', async () => {
    setup('/monitors', (url, init) => url.pathname === '/api/v1/monitors' && init?.method === 'POST'
      ? data({ ...fixture, priority: 'LOW' }, 201) : undefined);
    await screen.findByRole('heading', { name: 'Monitors' });
    fireEvent.click(screen.getByRole('button', { name: 'New monitor' }));
    fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value: 'https://user@example.test/#bad' } });
    fireEvent.change(screen.getByLabelText('Latency threshold (ms)'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    expect(screen.getAllByRole('alert')).toHaveLength(3);
    expect(requests.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '  Gateway  ' } });
    fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value: fixture.url } });
    fireEvent.change(screen.getByLabelText('Latency threshold (ms)'), { target: { value: '500' } });
    fireEvent.change(within(screen.getByRole('region', { name: 'Create monitor' })).getByLabelText('Priority'), { target: { value: 'LOW' } });
    expect(screen.getByText('Base interval 60 seconds')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create monitor' }));
    expect(await screen.findByRole('heading', { name: 'Gateway' })).toBeTruthy();
    expect(location.pathname).toBe(`/monitors/${id}`);
    const post = requests.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      name: 'Gateway', url: fixture.url, priority: 'LOW', schedulingMode: 'ADAPTIVE', latencyThresholdMs: 500,
      notificationsEnabled: true,
    });
  });

  it('keeps form values and prevents duplicate submits while the server processes a rejected target', async () => {
    let rejectTarget: (response: Response) => void = () => {};
    setup('/monitors', (_url, init) => init?.method === 'POST'
      ? new Promise((resolve) => { rejectTarget = resolve; }) : undefined);
    fireEvent.click(await screen.findByRole('button', { name: 'New monitor' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New endpoint' } });
    fireEvent.change(screen.getByLabelText('Endpoint URL'), { target: { value: fixture.url } });
    const create = screen.getByRole('button', { name: 'Create monitor' });
    fireEvent.click(create);
    fireEvent.click(create);
    expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    rejectTarget(reply({ error: { code: 'TARGET_NOT_ALLOWED' } }, 403));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Use an endpoint approved for monitoring by this Pulse server.');
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'New endpoint');
    expect(screen.getByLabelText('Endpoint URL')).toHaveProperty('value', fixture.url);
  });

  it('paginates without per-row requests and resets the page when viewing archived monitors', async () => {
    setup('/monitors', (url) => {
      if (url.pathname !== '/api/v1/monitors') return;
      const page = Number(url.searchParams.get('page'));
      if (url.searchParams.get('status') === 'ARCHIVED') return list([], page);
      return list([{ ...fixture, name: `Page ${page} item` }], page, page === 1);
    });
    await screen.findByText('Page 1 item');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2 item');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'ARCHIVED' } });
    await screen.findByText('No monitors match these filters.');
    expect(requests.mock.calls.map(([path]) => path)).toEqual([
      '/api/v1/auth/me', '/api/v1/monitors?page=1&limit=20', '/api/v1/monitors?page=2&limit=20',
      '/api/v1/monitors?page=1&limit=20&status=ARCHIVED',
    ]);
  });

  it('edits only changed settings and pauses and resumes using confirmed status', async () => {
    let current = fixture;
    setup(`/monitors/${id}`, (url, init) => {
      if (init?.method === 'PATCH') current = { ...current, ...JSON.parse(String(init.body)) };
      return url.pathname === detail || url.pathname === `${detail}/status` ? data(current) : undefined;
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit settings' }));
    expect(screen.getByLabelText('Endpoint URL')).toHaveProperty('readOnly', true);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed gateway' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByRole('heading', { name: 'Renamed gateway' });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toHaveProperty('disabled', false));
    expect(requests.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url, init]) => [url, JSON.parse(String(init?.body))]))
      .toEqual([[detail, { name: 'Renamed gateway' }], [`${detail}/status`, { status: 'PAUSED' }], [`${detail}/status`, { status: 'ACTIVE' }]]);
  });

  it('requires named archive confirmation, explains a blocked archive, and refreshes details', async () => {
    setup(`/monitors/${id}`, (_url, init) => init?.method === 'PATCH' ? reply({ error: { code: 'OPEN_INCIDENT' } }, 409) : undefined);
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    expect(screen.getByRole('heading', { name: 'Archive Gateway?' })).toBeTruthy();
    expect(requests.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm archive' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'This monitor has an open incident. Resolve it before archiving.');
    await waitFor(() => expect(requests.mock.calls.filter(([path]) => path === detail)).toHaveLength(2));
  });

  it('keeps archived details readable and omits lifecycle actions', async () => {
    setup(`/monitors/${id}`, (url) => url.pathname === detail ? data({ ...fixture, status: 'ARCHIVED' }) : undefined);
    await screen.findByRole('heading', { name: 'Gateway' });
    expect(screen.getByText('Archived')).toBeTruthy();
    expect(screen.getByText(fixture.url)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Edit settings|Resume|Pause|Archive|Run check/ })).toBeNull();
    expect(await screen.findByText('No checks in this window.')).toBeTruthy();
  });

  it('keeps Overview chart selection separate from Details navigation and supports Back', async () => {
    setup('/');
    const select = await screen.findByRole('button', { name: 'Gateway' });
    fireEvent.click(select);
    expect(select.getAttribute('aria-pressed')).toBe('true');
    expect(location.pathname).toBe('/');
    fireEvent.click(screen.getByRole('link', { name: 'Details for Gateway' }));
    await screen.findByRole('heading', { name: 'Gateway' });
    expect(location.pathname).toBe(`/monitors/${id}`);
    history.back();
    await screen.findByRole('heading', { name: 'Overview' });
    expect(location.pathname).toBe('/');
  });

  it('uses one range for analytics and history and clears the history page when filters change', async () => {
    setup(`/monitors/${id}`, (url) => {
      if (url.pathname === `${detail}/checks`) {
        const page = Number(url.searchParams.get('page'));
        return list([], page, page === 1);
      }
    });
    await screen.findByRole('heading', { name: 'Gateway' });
    fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2');
    fireEvent.change(screen.getByLabelText('Time window'), { target: { value: '7d' } });
    await screen.findByText('Page 1');
    expect(requests.mock.calls.map(([path]) => path)).toContain(`${detail}/analytics?range=7d`);
    expect(requests.mock.calls.map(([path]) => path)).toContain(`${detail}/checks?page=1&limit=20&range=7d`);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2');
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'MANUAL' } });
    await screen.findByText('Page 1');
    expect(requests.mock.calls.map(([path]) => path)).toContain(`${detail}/checks?page=1&limit=20&range=7d&kind=MANUAL`);
  });

  it('uses the same generic unavailable view for missing or inaccessible monitors', async () => {
    setup(`/monitors/${id}`, (url) => url.pathname === detail ? reply({ error: { message: 'Private error from a fixture' } }, 404) : undefined);
    await screen.findByRole('heading', { name: 'Monitor unavailable' });
    expect(screen.queryByText('Private error from a fixture')).toBeNull();
    expect(screen.getByRole('link', { name: '← Monitors' }).getAttribute('href')).toBe('/monitors');
  });
});
