import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { demoRequest } from '../src/demo/api';
import { demoTargets, identityId } from '../src/demo/seed';
import { analytics, checksInWindow, createDemoStore, demoStore, demoWindow, overview, transitionDelay } from '../src/demo/store';
import type { Check, Data, ManualReceipt, MonitorDetail, Range } from '../src/services/types';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

describe('dashboard demo', () => {
  it('seeds matching health, alerts and percentile windows across all ranges', () => {
    const state = createDemoStore(undefined, () => 1_800_000_000_000).snapshot();
    expect(state.monitors.map((row) => row.health).sort()).toEqual(['DEGRADED', 'DEGRADED', 'DOWN', ...Array(7).fill('HEALTHY')]);
    expect(state.monitors.every((row) => new URL(row.url).hostname.endsWith('.example'))).toBe(true);
    expect(state.incidents.filter((row) => row.state === 'RESOLVED')).toHaveLength(2);
    expect(state.notifications).toHaveLength(5);
    for (const [range, count] of Object.entries({ '1h': 60, '24h': 96, '7d': 168, '30d': 120 })) {
      const key = range as Range;
      const result = overview(state, key);
      expect(result).toMatchObject({ activeMonitorCount: 10, openIncidentCount: 1 });
      expect(result.metrics.completedChecks).toBeGreaterThan(0);
      expect(result.metrics.successRatePct).toBeLessThan(100);
      expect(result.metrics.gapCount).toBeGreaterThan(0);
      const window = demoWindow(key, state.clock);
      const response = analytics(state, identityId, key);
      expect(response.buckets).toHaveLength(count);
      const first = Array.from(checksInWindow(state, identityId, window.from))
        .filter((check) => Date.parse(check.finishedAt) < window.from + window.size && check.httpStatus === 200)
        .map((check) => check.durationMs!).sort((a, b) => a - b);
      expect(response.buckets[0].metrics).toEqual({
        p50Ms: first[Math.ceil(first.length * 0.5) - 1] ?? null, p95Ms: first[Math.ceil(first.length * 0.95) - 1] ?? null,
      });
    }
  });

  it('confirms two separate observations in each direction and emits only one message per edge', () => {
    vi.useFakeTimers();
    const store = createDemoStore();
    const countOpen = () => store.snapshot().incidents.filter(({ state }) => state === 'OPEN').length;
    expect(countOpen()).toBe(1);
    store.outage();
    store.outage();
    expect(store.monitor(identityId)?.health).toBe('SUSPECTED');
    expect(countOpen()).toBe(1);
    vi.advanceTimersByTime(transitionDelay);
    const incident = store.openIncident(identityId)!;
    expect(incident.firstFailureAt < incident.confirmedAt).toBe(true);
    expect(countOpen()).toBe(2);
    store.outage();
    store.outage();
    expect(store.monitor(identityId)?.health).toBe('RECOVERING');
    expect(store.openIncident(identityId)?.id).toBe(incident.id);
    vi.advanceTimersByTime(transitionDelay);
    expect(countOpen()).toBe(1);
    const resolved = store.snapshot().incidents.find(({ id }) => id === incident.id)!;
    expect(resolved.events.map(({ eventType }) => eventType)).toEqual(['OPENED', 'RECOVERING', 'RESOLVED']);
    expect(resolved.resolvedAt! > resolved.recoveryStartedAt!).toBe(true);
    expect(store.snapshot().notifications.filter(({ incidentId }) => incidentId === incident.id).map(({ eventType }) => eventType))
      .toEqual(['RESOLVED', 'OPENED']);
  });

  it('resumes an interrupted confirmation on reload and cancels a pending transition on reset', () => {
    vi.useFakeTimers();
    const original = createDemoStore(sessionStorage);
    original.outage();
    vi.clearAllTimers();
    const reloaded = createDemoStore(sessionStorage);
    expect(reloaded.monitor(identityId)?.health).toBe('SUSPECTED');
    vi.advanceTimersByTime(transitionDelay);
    expect(reloaded.snapshot().incidents).toHaveLength(4);
    reloaded.outage();
    expect(reloaded.monitor(identityId)?.health).toBe('RECOVERING');
    reloaded.reset();
    vi.advanceTimersByTime(transitionDelay * 2);
    expect(reloaded.snapshot().checks).toHaveLength(0);
    expect(reloaded.snapshot().incidents).toHaveLength(3);
    expect(createDemoStore(sessionStorage).monitor(identityId)?.health).toBe('HEALTHY');
  });

  it('respects alert settings and keeps a manual observation out of scheduled health and analytics', () => {
    vi.useFakeTimers();
    const store = createDemoStore({ getItem() { throw Error(); }, setItem() { throw Error(); } });
    store.update(store.monitor(identityId)!, { notificationsEnabled: false });
    store.outage();
    vi.advanceTimersByTime(transitionDelay);
    const before = store.snapshot();
    expect(store.manual(store.monitor(identityId)!).outcome).toBe('FAILED');
    expect(store.monitor(identityId)).toEqual(before.monitors[0]);
    expect(store.snapshot().incidents).toEqual(before.incidents);
    expect(overview(store.snapshot(), '1h')).toEqual(overview(before, '1h'));
    expect(analytics(store.snapshot(), identityId, '1h')).toEqual(analytics(before, identityId, '1h'));
    store.outage();
    vi.advanceTimersByTime(transitionDelay);
    expect(store.snapshot().notifications).toHaveLength(5);
  });

  it('uses only fictional targets, preserves archived history and rejects unsupported calls locally', async () => {
    demoStore().reset();
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const fields = { name: 'Catalog', url: demoTargets[0], priority: 'LOW', schedulingMode: 'FIXED',
      latencyThresholdMs: 350, notificationsEnabled: true };
    const submit = (url: string) => demoRequest<Data<MonitorDetail>>('/monitors',
      { method: 'POST', body: JSON.stringify({ ...fields, url }) });
    await expect(submit('https://real.invalid/health')).rejects.toMatchObject({ status: 400 });
    await expect(demoRequest('/auth/me')).rejects.toMatchObject({ status: 404 });
    const created = await submit(fields.url);
    expect(created.status).toBe(201);
    const path = `/monitors/${created.body.data.id}`;
    const receipt = await demoRequest<Data<ManualReceipt>>(`${path}/checks`, { method: 'POST' });
    expect((await demoRequest<Data<Check>>(`${path}/checks/${receipt.body.data.runId}`)).body.data.kind).toBe('MANUAL');
    const status = (target: string, value: string) => demoRequest(`${target}/status`,
      { method: 'PATCH', body: JSON.stringify({ status: value }) });
    await status(path, 'PAUSED');
    await status(path, 'ACTIVE');
    await status(path, 'ARCHIVED');
    expect((await demoRequest<{ data: Check[] }>(`${path}/checks`)).body.data).toHaveLength(1);
    const open = demoStore().snapshot().incidents.find(({ state }) => state === 'OPEN')!;
    await expect(status(`/monitors/${open.monitorId}`, 'ARCHIVED')).rejects.toMatchObject({ code: 'OPEN_INCIDENT' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('opens the dashboard in demo mode without auth, fetch or EventSource and links back from Lab', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'demo');
    const fetch = vi.fn();
    const stream = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('EventSource', stream);
    history.replaceState(null, '', '/login');
    const { App } = await import('../src/App');
    await import('../src/pages/OverviewPage');
    await import('../src/pages/PulseLabPage');
    render(<App />);
    await screen.findByRole('heading', { name: 'Overview' }, { timeout: 4000 });
    expect(location.pathname).toBe('/');
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'How it works' }));
    const back = await screen.findByRole('link', { name: 'Back to Pulse' });
    fireEvent.click(back);
    await screen.findByRole('heading', { name: 'Overview' });
    expect(fetch).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  it('still checks the session in the normal app despite a demo URL or storage value', async () => {
    vi.resetModules();
    vi.stubEnv('MODE', 'production');
    sessionStorage.setItem('pulse-demo-v1', '{}');
    history.replaceState(null, '', '/?demo=1');
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    const { App } = await import('../src/App');
    await act(async () => { render(<App />); });
    await waitFor(() => expect(location.pathname).toBe('/login'));
    expect(fetch).toHaveBeenCalledWith('/api/v1/auth/me', expect.objectContaining({ credentials: 'same-origin' }));
    expect(screen.queryByText('Interactive demo · Simulated data')).toBeNull();
  });
});
