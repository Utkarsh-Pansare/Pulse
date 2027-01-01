import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { buildScenario } from '../src/lab/scenarios';
// Load the dashboard before interaction waits so they measure routing and requests.
import '../src/pages/OverviewPage';
import { PulseLabPage } from '../src/pages/PulseLabPage';

const click = (name: string) => fireEvent.click((name === 'Play' || name === 'Pause'
  ? within(screen.getByRole('group', { name: 'Playback controls' })) : screen).getByRole('button', { name }));
const advance = (ms = 2800) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.removeItem('pulse.theme');
  delete document.documentElement.dataset.theme;
  history.replaceState(null, '', '/');
});

describe('illustrative scenarios', () => {
  it.each([
    [0, 'Two failures confirm an outage', 2, 'Resolved #042'],
    [1, 'Suspected, with no email yet', 0, 'None'],
    [2, 'The monitor turns amber', 0, 'None'],
    [3, 'The lease expires', 0, 'None'],
    [4, 'The job is published again', 0, 'None'],
    [5, 'Mail delivery stalls', 2, 'Resolved #042'],
  ] as const)('scenario %i has its own fault and expected final state', (mode, milestone, emails, incident) => {
    const steps = buildScenario(mode);
    expect(steps[0]).toMatchObject({ health: 'Healthy', api: 'HTTP 200', emails: 0, incident: 'None' });
    expect(steps.some(step => step.title === milestone)).toBe(true);
    expect(steps.every((step, index) => !index || step.t >= steps[index - 1].t)).toBe(true);
    expect(steps.at(-1)).toMatchObject({ health: 'Healthy', emails, incident });
    expect(steps.filter(step => step.mailEvent)).toHaveLength(emails);
  });

  it('keeps one incident and opening message through failed recovery', () => {
    const steps = buildScenario(0, true);
    expect(steps[1]).toMatchObject({ api: 'HTTP 500', health: 'Healthy' });
    expect(steps.find(step => step.event === 'Incident #042 opened')).toMatchObject({ mail: 'Pending', emails: 0 });
    expect(steps.find(step => step.event === 'Recovery failed')).toMatchObject({ health: 'Down', incident: 'Open #042', emails: 1 });
    expect(steps.filter(step => step.event === 'Incident #042 opened')).toHaveLength(1);
    expect(steps.filter(step => step.mailEvent).map(step => step.mailEvent)).toEqual(['Identity API is down', 'Identity API has recovered']);
    expect(buildScenario(3).find(step => step.health === 'Stale')).toMatchObject({ obs: 'GAP · no sample', incident: 'None' });
  });
});

describe('playback', () => {
  it('pauses at the recovery choice and rebuilds the timeline and inbox when rewound', async () => {
    vi.useFakeTimers();
    render(<PulseLabPage returnTo="/login" />);
    click('Trigger outage →');
    const decision = buildScenario(0).findIndex(step => step.branch === 'choose');
    for (let i = 0; i < decision; i++) await advance();
    expect(screen.getByRole('heading', { name: 'The opening alert arrives' })).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next step' }) as HTMLButtonElement).disabled).toBe(true);
    click('Try failed recovery');
    await advance();
    expect(screen.getByRole('heading', { name: 'The service fails again' })).toBeTruthy();
    expect(screen.getByText('Open #042')).toBeTruthy();
    click('Inbox (1)');
    expect(within(screen.getByRole('region', { name: 'Simulated messages' })).getByText('Identity API is down')).toBeTruthy();
    fireEvent.change(screen.getByRole('slider'), { target: { value: decision } });
    click('Restore service →');
    await advance();
    await advance();
    expect(screen.getByText('Resolved #042')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Inbox (2)' })).toBeTruthy();
    click('Event timeline');
    expect(screen.queryByText('Recovery failed')).toBeNull();
    click('Replay scenario');
    expect(screen.getByRole('button', { name: 'Inbox (0)' })).toBeTruthy();
    expect(screen.getAllByText('None', { selector: '.values b' })).toHaveLength(2);
  });

  it('supports keyboard inspection, engineering labels, pausing and clock cleanup', async () => {
    vi.useFakeTimers();
    const app = render(<PulseLabPage returnTo="/" />);
    expect(screen.getAllByRole('button', { name: /^Inspect / })).toHaveLength(9);
    click('Engineering view');
    expect(screen.getByText('Technical details enabled')).toBeTruthy();
    click('Trigger outage →');
    const scheduler = screen.getByRole('button', { name: 'Inspect Scheduler' });
    fireEvent.keyDown(scheduler, { key: 'Enter' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await advance(6000);
    expect(screen.getByRole('heading', { name: 'The API starts failing' })).toBeTruthy();
    click('Back to map');
    expect(document.activeElement).toBe(scheduler);
    click('Play');
    await advance();
    expect(screen.getByRole('heading', { name: 'The scheduler reserves a check' })).toBeTruthy();
    app.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('auto-chooses failed recovery during the guided tour and keeps simulated timestamps at 2×', async () => {
    vi.useFakeTimers();
    render(<PulseLabPage returnTo="/login" />);
    click('Watch the 35s tour');
    click('Pause tour');
    const caption = screen.getByRole('heading', { level: 3 }).textContent;
    await advance(5500);
    expect(screen.getByRole('heading', { level: 3 }).textContent).toBe(caption);
    fireEvent.change(screen.getByRole('combobox', { name: 'Playback speed' }), { target: { value: '2' } });
    click('Resume tour');
    for (let i = 0; i < buildScenario(0, true).length - 2; i++) await advance(1400);
    expect(screen.getByRole('heading', { name: 'One incident. Two emails.' })).toBeTruthy();
    expect(screen.getByText('T + 00:25')).toBeTruthy();
    expect(screen.getByText('Recovery failed')).toBeTruthy();
  });

  it('keeps the idle waveform static with reduced motion and still advances captions', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduced-motion'),
      addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const app = render(<PulseLabPage returnTo="/login" />);
    const waveform = () => app.container.querySelector('.lab-ecg path')?.getAttribute('d');
    const initialWaveform = waveform();
    await advance();
    expect(vi.getTimerCount()).toBe(0);
    expect(waveform()).toBe(initialWaveform);
    click('Trigger outage →');
    await advance();
    expect(screen.getByRole('heading', { name: 'The scheduler reserves a check' })).toBeTruthy();
    expect(waveform()).toBe(initialWaveform);
  });
});

describe('public routing', () => {
  it.each(['/login', '/register'])('shows the lab link on %s when signed out', async route => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: {} }, { status: 401 })));
    history.replaceState(null, '', route);
    render(<App />);
    const page = await screen.findByRole('main');
    const link = await within(page).findByRole('link', { name: 'How it works' });
    fireEvent.click(link);
    await screen.findByRole('heading', { name: 'Take an API offline.' });
  });

  it('loads directly and survives Back/Forward route events with the backend unavailable', async () => {
    const requests = vi.fn().mockRejectedValue(new Error('Offline'));
    const streams = vi.fn();
    vi.stubGlobal('fetch', requests);
    vi.stubGlobal('EventSource', streams);
    history.replaceState(null, '', '/how-it-works');
    render(<App />);
    await screen.findByRole('heading', { name: 'Take an API offline.' });
    expect(requests).not.toHaveBeenCalled();
    expect(streams).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: 'Back to Pulse' }));
    expect(location.pathname).toBe('/login');
    await screen.findByRole('alert');
    expect(requests).toHaveBeenCalledTimes(1);
    history.replaceState(null, '', '/how-it-works');
    fireEvent.popState(window);
    await screen.findByRole('heading', { name: 'Take an API offline.' });
    expect(requests).toHaveBeenCalledTimes(1);
    expect(streams).not.toHaveBeenCalled();
  });

  it('stops the signed-in stream in the lab and revalidates before reconnecting once', async () => {
    const connections: Source[] = [];
    class Source extends EventTarget {
      static OPEN = 1;
      static CLOSED = 2;
      readyState = 0;
      close = vi.fn(() => { this.readyState = 2; });
      constructor() { super(); connections.push(this); }
    }
    vi.stubGlobal('EventSource', Source);
    const me = vi.fn(() => Response.json({ data: { id: 'owner', name: 'Fixture Owner', email: 'owner@example.test' } }));
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      const url = new URL(path, window.location.origin);
      switch (url.pathname) {
        case '/api/v1/auth/me':
          return me();
        case '/api/v1/analytics/overview':
          return Response.json({ data: { to: '2026-06-02T09:00:00.000Z', activeMonitorCount: 0, openIncidentCount: 0,
            metrics: { completedChecks: 0, gapCount: 0, p95Ms: null, successRatePct: null } } });
        case '/api/v1/monitors':
        case '/api/v1/incidents':
          return Response.json({ data: [], meta: { page: 1, limit: Number(url.searchParams.get('limit')), hasNext: false } });
        default:
          throw new Error(`Unexpected request to ${url.pathname}`);
      }
    }));
    history.replaceState(null, '', '/');
    render(<App />);
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    await screen.findByText('0 active monitors');
    await waitFor(() => expect(connections).toHaveLength(1));
    fireEvent.click(within(nav).getByRole('link', { name: 'How it works' }));
    await screen.findByRole('heading', { name: 'Take an API offline.' });
    expect(connections[0].close).toHaveBeenCalledOnce();
    expect(me).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('link', { name: 'Back to Pulse' }));
    await screen.findByRole('navigation', { name: 'Main navigation' });
    await screen.findByText('0 active monitors');
    await waitFor(() => expect(connections).toHaveLength(2));
    expect(me).toHaveBeenCalledTimes(2);
  });
});
