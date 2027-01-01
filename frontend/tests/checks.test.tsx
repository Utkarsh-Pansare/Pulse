import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckHistory } from '../src/components/CheckHistory';
import { MetricHelpProvider } from '../src/components/MetricHelp';
import type { Check, ManualReceipt } from '../src/services/types';

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const runId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const base = `/api/v1/monitors/${id}/checks`;
const location = `${base}/${runId}`;
const accepted: ManualReceipt = { runId, monitorId: id, kind: 'MANUAL', state: 'PENDING' };
const healthy: Check = {
  runId, monitorId: id, kind: 'MANUAL', finishedAt: '2026-06-01T12:00:00Z', outcome: 'HEALTHY', durationMs: 0,
  httpStatus: 200, errorKind: null,
};
const requests = vi.fn<(path: string, options?: RequestInit) => Promise<Response>>();
const reply = (body: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(body), { status, headers });
const data = (body: unknown, status = 200, headers?: HeadersInit) => reply({ data: body }, status, headers);
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setup(overrides: {
  active?: boolean;
  post?: () => Response | Promise<Response>;
  poll?: () => Response | Promise<Response>;
  list?: (path: string) => Response;
} = {}) {
  requests.mockImplementation(async (path, init) => {
    if (path === base && init?.method === 'POST') return overrides.post?.() ?? data(accepted, 202, { Location: location });
    if (path === location) return overrides.poll?.() ?? data(healthy);
    if (path.startsWith(`${base}?`)) return overrides.list?.(path) ?? reply({ data: [], meta: { page: 1, limit: 20, hasNext: false } });
    throw new Error('Unexpected request');
  });
  const onExpired = vi.fn();
  const onPage = vi.fn();
  return {
    ...render(<MetricHelpProvider><CheckHistory id={id} active={overrides.active ?? true} range="24h" page={1}
      refresh={0} onPage={onPage} onExpired={onExpired} /></MetricHelpProvider>), onExpired, onPage,
  };
}

const postCalls = () => requests.mock.calls.filter(([path, options]) => path === base && options?.method === 'POST');
const pollCalls = () => requests.mock.calls.filter(([path]) => path === location);
const historyCalls = () => requests.mock.calls.filter(([path]) => path.startsWith(`${base}?`));
const runButton = () => screen.getByRole('button', { name: 'Run check' });

beforeEach(() => {
  vi.useFakeTimers();
  requests.mockReset();
  vi.stubGlobal('fetch', requests);
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('check history and manual runs', () => {
  it('keeps archived history accessible, with no Run check control and distinct manual results', async () => {
    setup({ active: false, list: () => reply({ data: [healthy], meta: { page: 1, limit: 20, hasNext: false } }) });
    await tick();
    expect(screen.queryByRole('button', { name: 'Run check' })).toBeNull();
    const table = within(screen.getByRole('table'));
    expect(table.getByText('Manual')).toBeTruthy();
    expect(table.getByText('0 ms')).toBeTruthy();
    expect(table.getByText('200')).toBeTruthy();
    expect(postCalls()).toHaveLength(0);
  });

  it('sends one bodyless POST, honors 202 timing and shows a result independently of history filters', async () => {
    let requestsRead = 0;
    setup({
      post: () => data(accepted, 202, { Location: location, 'Retry-After': '3' }),
      poll: () => ++requestsRead === 1 ? data({ ...accepted, state: 'RUNNING' }, 202, { 'Retry-After': '1' }) : data(healthy),
    });
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'SCHEDULED' } });
    fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'FAILED' } });
    await tick();
    const button = runButton();
    fireEvent.click(button);
    fireEvent.click(button);
    await tick();
    expect(postCalls()).toHaveLength(1);
    expect(postCalls()[0][1]).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    expect(postCalls()[0][1]?.body).toBeUndefined();
    expect(screen.getByText('Manual check pending…')).toBeTruthy();
    await tick(2_999);
    expect(pollCalls()).toHaveLength(0);
    await tick(1);
    expect(screen.getByText('Manual check running…')).toBeTruthy();
    expect(pollCalls()).toHaveLength(1);
    const before = historyCalls().length;
    await tick(1000);
    expect(within(screen.getByRole('status', { name: 'Manual check result' })).getByText('0 ms')).toBeTruthy();
    expect(screen.getByText('No checks match these filters.')).toBeTruthy();
    expect(historyCalls()).toHaveLength(before + 1);
    expect(historyCalls().at(-1)?.[0]).toContain('kind=SCHEDULED&outcome=FAILED');
    expect(postCalls()).toHaveLength(1);
  });

  it('treats an interrupted GAP as terminal and never polls again', async () => {
    setup({ poll: () => data({ ...healthy, outcome: 'GAP', errorKind: 'INTERRUPTED', durationMs: null, httpStatus: null }) });
    fireEvent.click(runButton());
    await tick(2_000);
    const result = within(screen.getByRole('status', { name: 'Manual check result' }));
    expect(result.getByText('Manual check ended without an observation.')).toBeTruthy();
    expect(result.getByText('Check interrupted')).toBeTruthy();
    await tick(50_000);
    expect(postCalls()).toHaveLength(1);
    expect(pollCalls()).toHaveLength(1);
  });

  it.each([[409, 'MONITOR_BUSY', 'A check is already in progress'], [429, 'RATE_LIMITED', 'The manual check limit was reached']] as const)(
    'honors cooldown when POST responds %s', async (status, code, message) => {
      setup({ post: () => reply({ error: { code } }, status, { 'Retry-After': '4' }) });
      fireEvent.click(runButton());
      await tick();
      expect(screen.getByRole('alert').textContent).toContain(message);
      await tick(3_999);
      expect(runButton()).toHaveProperty('disabled', true);
      await tick(1);
      expect(runButton()).toHaveProperty('disabled', false);
      expect(postCalls()).toHaveLength(1);
      expect(pollCalls()).toHaveLength(0);
    },
  );

  it('stops after thirty seconds, aborts an in-flight poll and continues with the same receipt', async () => {
    let polls = 0;
    setup({ poll: () => ++polls === 1 ? new Promise(() => {}) : data(healthy) });
    fireEvent.click(runButton());
    await tick(2_000);
    const signal = pollCalls()[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await tick(28_000);
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByRole('button', { name: 'Run check' })).toBeNull();
    const checkStatus = screen.getByRole('button', { name: 'Check status' });
    await tick(10_000);
    expect(pollCalls()).toHaveLength(1);
    fireEvent.click(checkStatus);
    await tick();
    expect(screen.getByRole('status', { name: 'Manual check result' })).toBeTruthy();
    expect(postCalls()).toHaveLength(1);
    expect(pollCalls()).toHaveLength(2);
  });

  it.each(['https://example.test', '', '?other=run'])(
    'rejects a receipt that points outside its exact same-origin check resource (%s)', async (change) => {
      const to = change.startsWith('http') ? `${change}${location}` : change ? `${location}${change}` : `${base}/${id}`;
      setup({ post: () => data(accepted, 202, { Location: to }) });
      fireEvent.click(runButton());
      await tick(35_000);
      expect(screen.getByRole('alert').textContent).toContain('Look in check history');
      expect(postCalls()).toHaveLength(1);
      expect(requests.mock.calls).toHaveLength(2);
    },
  );

  it('does not retry an uncertain POST and aborts requests on unmount', async () => {
    let reject: (error: Error) => void = () => {};
    const { unmount } = setup({ post: () => new Promise((_, fail) => { reject = fail; }) });
    fireEvent.click(runButton());
    reject(new Error('connection reset'));
    await tick(35_000);
    expect(screen.getByRole('alert').textContent).toContain('Look in check history');
    expect(postCalls()).toHaveLength(1);
    fireEvent.click(runButton());
    await tick();
    const signal = postCalls().at(-1)?.[1]?.signal;
    unmount();
    expect(signal?.aborted).toBe(true);
    await tick(35_000);
    expect(pollCalls()).toHaveLength(0);
  });

  it('cancels an established polling timer on unmount', async () => {
    const { unmount } = setup();
    fireEvent.click(runButton());
    await tick();
    unmount();
    await tick(35_000);
    expect(postCalls()).toHaveLength(1);
    expect(pollCalls()).toHaveLength(0);
  });

  it('uses shared session expiry handling when the check status returns 401', async () => {
    const { onExpired } = setup({ poll: () => reply({ error: { code: 'UNAUTHENTICATED' } }, 401) });
    fireEvent.click(runButton());
    await tick(2000);
    expect(onExpired).toHaveBeenCalledOnce();
    await tick(35_000);
    expect(pollCalls()).toHaveLength(1);
  });
});
