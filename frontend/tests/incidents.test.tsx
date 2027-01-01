import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import '../src/pages/IncidentsPage';
import '../src/pages/NotificationsPage';
import type { IncidentDetail, Notification } from '../src/services/types';

const incidentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const monitorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const user = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Test owner', email: 'owner@example.test' };
const date = '2026-06-01T09:00:00.000Z';
const incident: IncidentDetail = {
  id: incidentId, monitorId, state: 'OPEN', firstFailureAt: date, confirmedAt: '2026-06-01T09:00:02.000Z',
  recoveryStartedAt: '2026-06-01T09:00:12.000Z', resolvedAt: null, cause: 'TIMEOUT',
  events: [
    { id: '1', eventType: 'OPENED', occurredAt: '2026-06-01T09:00:02.000Z' },
    { id: '2', eventType: 'RECOVERING', occurredAt: '2026-06-01T09:00:06.000Z' },
    { id: '3', eventType: 'RECOVERY_FAILED', occurredAt: '2026-06-01T09:00:10.000Z' },
    { id: '4', eventType: 'RECOVERING', occurredAt: '2026-06-01T09:00:12.000Z' },
  ],
};
const email: Notification = {
  id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', incidentId, eventType: 'OPENED', state: 'PENDING',
  attempts: 0, createdAt: date, nextAttemptAt: null, sentAt: null,
};
const requests = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function setup(route: string, override?: (url: URL) => Response | undefined) {
  history.replaceState(null, '', route);
  requests.mockImplementation(async (path) => {
    const url = new URL(path, location.href);
    const custom = override?.(url);
    if (custom) return custom;
    const page = Number(url.searchParams.get('page') ?? 1);
    const meta = { page, limit: 20, hasNext: page === 1 };
    switch (url.pathname) {
      case '/api/v1/auth/me': return json({ data: user });
      case '/api/v1/incidents': return json({ data: [incident], meta });
      case `/api/v1/incidents/${incidentId}`: return json({ data: incident });
      case '/api/v1/notifications': return json({ data: url.searchParams.has('state') ? [] : [email], meta });
      default: throw new Error('Unexpected request');
    }
  });
  render(<App />);
}

beforeEach(() => {
  localStorage.clear();
  requests.mockReset();
  vi.stubGlobal('fetch', requests);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('incident and notification history', () => {
  it('preserves repeated timeline events in server order and distinguishes failure from confirmation', async () => {
    setup(`/incidents/${incidentId}`);
    const timeline = await screen.findByRole('list', { name: 'Incident events' });
    const labels = within(timeline).getAllByRole('button').map((button) => button.textContent?.trim().replace(/i$/, '').trim());
    expect(labels).toEqual(['Outage confirmed', 'Recovery started', 'Recovery failed', 'Recovery started']);
    expect(screen.getByText('Open · Recovering')).toBeTruthy();
    const times = [...screen.getByRole('region', { name: 'Incident summary' }).querySelectorAll('time')];
    expect(times.slice(0, 2).map((time) => time.dateTime)).toEqual([incident.firstFailureAt, incident.confirmedAt]);
    expect(screen.getByRole('link', { name: 'View email history' }).getAttribute('href')).toBe(`/notifications?incidentId=${incidentId}`);
    expect(requests.mock.calls.map(([path]) => path)).toEqual(['/api/v1/auth/me', `/api/v1/incidents/${incidentId}`]);
  });

  it('uses the same timeline for a resolved incident', async () => {
    const resolvedAt = '2026-06-01T09:00:20.000Z';
    setup(`/incidents/${incidentId}`, (url) => url.pathname === `/api/v1/incidents/${incidentId}`
      ? json({ data: { ...incident, state: 'RESOLVED', resolvedAt,
        events: [...incident.events, { id: '5', eventType: 'RESOLVED', occurredAt: resolvedAt }] } }) : undefined);
    expect(await screen.findByText('Resolved', { selector: '.status-badge' })).toBeTruthy();
    const timeline = screen.getByRole('list', { name: 'Incident events' });
    expect(within(timeline).getAllByRole('listitem').at(-1)?.textContent).toContain('Incident resolved');
  });

  it('returns to the same incident filters and page without making per-row requests', async () => {
    setup(`/incidents?monitorId=${monitorId}&state=OPEN`);
    await screen.findByRole('link', { name: `Incident ${incidentId}` });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2');
    fireEvent.click(await screen.findByRole('link', { name: `Incident ${incidentId}` }));
    await screen.findByRole('heading', { name: 'Incident timeline' });
    fireEvent.click(screen.getByRole('link', { name: '← Incidents' }));
    await screen.findByRole('link', { name: `Incident ${incidentId}` });
    expect(location.search).toBe(`?monitorId=${monitorId}&state=OPEN&page=2`);
    expect(screen.getByRole('combobox', { name: 'State' })).toHaveProperty('value', 'OPEN');
    expect(requests.mock.calls.filter(([path]) => path === `/api/v1/incidents/${incidentId}`)).toHaveLength(1);
    expect(requests.mock.calls.some(([path]) => path.includes('/api/v1/monitors'))).toBe(false);
  });

  it('uses a generic unavailable view for an inaccessible incident', async () => {
    setup(`/incidents/${incidentId}`, (url) => url.pathname !== '/api/v1/auth/me'
      ? json({ error: { message: 'Private fixture information' } }, 404) : undefined);
    await screen.findByRole('heading', { name: 'Incident unavailable' });
    expect(screen.queryByText('Private fixture information')).toBeNull();
  });

  it('shows email attempts and nullable times and resets pagination for the state filter', async () => {
    setup(`/notifications?incidentId=${incidentId}&page=2`);
    const table = within(await screen.findByRole('table'));
    expect(table.getByText('0')).toBeTruthy();
    expect(table.getAllByLabelText('Unavailable')).toHaveLength(2);
    expect(table.getByRole('link', { name: `Incident ${incidentId}` }).getAttribute('href')).toBe(`/incidents/${incidentId}`);
    fireEvent.click(table.getByRole('button', { name: 'State' }));
    expect(screen.getByRole('tooltip').textContent).toContain('SMTP server accepted');
    fireEvent.change(screen.getByRole('combobox', { name: 'State' }), { target: { value: 'SENT' } });
    await screen.findByText('No email records to show.');
    expect(requests.mock.calls.at(-1)?.[0]).toBe(`/api/v1/notifications?page=1&limit=20&state=SENT&incidentId=${incidentId}`);
  });
});
