import type { SubscribeRefresh } from '../hooks/useEvents';
import { ranges, type Check, type Health, type IncidentDetail, type MonitorAnalytics, type MonitorDetail,
  type MonitorSettings, type MonitorStatus, type Overview, type Range } from '../services/types';
import { demoId, email, identityId, incidentEvent, initialRecords, intervals, iso, minute, observation, seedHistory } from './seed';

const storageKey = 'pulse-demo-v1';
export const transitionDelay = 950;
type Transition = 'confirm' | 'resolve';
type State = ReturnType<typeof initialRecords> & {
  seed: number;
  clock: number;
  sequence: number;
  checks: Check[];
  transition: Transition | null;
};
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;

function initial(seed: number): State {
  return { ...initialRecords(seed), seed, clock: seed, sequence: 1000, checks: [], transition: null };
}

function restore(storage: StorageAccess | undefined, now: () => number) {
  try {
    const raw = storage?.getItem(storageKey);
    const saved = raw ? JSON.parse(raw) as State : undefined;
    if (saved && Number.isFinite(saved.seed) && Number.isFinite(saved.clock) && Number.isInteger(saved.sequence)
      && Array.isArray(saved.monitors) && saved.monitors.some((monitor) => monitor.id === identityId)
      && Array.isArray(saved.checks) && Array.isArray(saved.incidents) && Array.isArray(saved.notifications)
      && (saved.transition === null || saved.transition === 'confirm' || saved.transition === 'resolve')) return saved;
  } catch { /* Storage may be unavailable. */ }
  return initial(now());
}

export function createDemoStore(storage?: StorageAccess, now = Date.now) {
  let state = restore(storage, now);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const subscribeRefresh: SubscribeRefresh = (refresh) => subscribe(() => refresh({ monitors: null }));
  const snapshot = () => state;

  function persist() {
    try { storage?.setItem(storageKey, JSON.stringify(state)); } catch { /* Continue in memory. */ }
  }
  function commit(next: State) {
    state = next;
    persist();
    listeners.forEach((listener) => listener());
  }
  const monitor = (id: string) => state.monitors.find((row) => row.id === id);
  const openIncident = (id: string) => state.incidents.find((row) => row.monitorId === id && row.state === 'OPEN');
  const replaceMonitor = (row: MonitorDetail) => state.monitors.map((item) => item.id === row.id ? row : item);
  const nextCheck = (priority: MonitorSettings['priority'], clock: number) => iso(clock + intervals[priority] * 1000);

  function create(fields: MonitorSettings & { url: string }) {
    const row: MonitorDetail = { ...fields, id: demoId(state.sequence), status: 'ACTIVE', health: 'UNKNOWN',
      isStale: false, lastCheckAt: null, nextCheckAt: nextCheck(fields.priority, state.clock) };
    commit({ ...state, sequence: state.sequence + 1, monitors: [row, ...state.monitors] });
    return row;
  }
  function update(row: MonitorDetail, fields: Partial<MonitorSettings> & { status?: MonitorStatus }) {
    const next = { ...row, ...fields };
    if (next.status !== 'ACTIVE') next.nextCheckAt = null;
    else if (row.status !== next.status || row.priority !== next.priority) next.nextCheckAt = nextCheck(next.priority, state.clock);
    commit({ ...state, monitors: replaceMonitor(next) });
    return next;
  }
  function manual(row: MonitorDetail) {
    const failed = row.health === 'DOWN' || row.health === 'SUSPECTED';
    const duration = failed ? 46 : row.health === 'DEGRADED' ? 620 : 112;
    const result = observation(row.id, demoId(state.sequence), state.clock - 1,
      failed ? 'FAILED' : duration > row.latencyThresholdMs ? 'DEGRADED' : 'HEALTHY', duration, 'MANUAL');
    commit({ ...state, sequence: state.sequence + 1, checks: [result, ...state.checks] });
    return result;
  }

  function scheduled(health: Health, transition: Transition | null) {
    const row = monitor(identityId)!;
    const clock = state.clock + intervals.CRITICAL * 1000;
    const failed = health === 'SUSPECTED' || health === 'DOWN';
    const latency = failed ? 49 : Math.min(126, row.latencyThresholdMs);
    const check = observation(row.id, demoId(state.sequence), clock - 1, failed ? 'FAILED' : 'HEALTHY', latency);
    const at = check.finishedAt;
    let incidents = state.incidents;
    let notifications = state.notifications;
    const open = openIncident(row.id);
    const sequence = state.sequence + 1;
    if (health === 'DOWN') {
      const incident: IncidentDetail = { id: demoId(sequence), monitorId: row.id, state: 'OPEN', cause: 'HTTP_STATUS',
        firstFailureAt: row.lastCheckAt!, confirmedAt: at, recoveryStartedAt: null, resolvedAt: null, events: [] };
      incident.events.push(incidentEvent(incident, 'OPENED', at));
      incidents = [incident, ...incidents];
      if (row.notificationsEnabled) notifications = [email(incident, 'OPENED', at), ...notifications];
    } else if (open && health === 'RECOVERING') {
      incidents = incidents.map((item) => item !== open ? item : { ...item, recoveryStartedAt: at,
        events: [...item.events, incidentEvent(item, 'RECOVERING', at)] });
    } else if (open && health === 'HEALTHY') {
      incidents = incidents.map((item) => item !== open ? item : { ...item, state: 'RESOLVED', resolvedAt: at,
        events: [...item.events, incidentEvent(item, 'RESOLVED', at)] });
      if (row.notificationsEnabled) notifications = [email(open, 'RESOLVED', at), ...notifications];
    }
    const monitors = replaceMonitor({ ...row, health, lastCheckAt: at, nextCheckAt: nextCheck(row.priority, clock) })
      .map((item) => item.id !== row.id && item.nextCheckAt && Date.parse(item.nextCheckAt) <= clock
        ? { ...item, nextCheckAt: nextCheck(item.priority, clock) } : item);
    commit({ ...state, clock, monitors, incidents, notifications, transition,
      sequence: sequence + Number(health === 'DOWN'), checks: [check, ...state.checks] });
    resume();
  }

  function resume() {
    if (!state.transition || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (state.transition) scheduled(state.transition === 'confirm' ? 'DOWN' : 'HEALTHY', null);
    }, transitionDelay);
  }
  function outage() {
    const row = monitor(identityId)!;
    if (row.status !== 'ACTIVE' || state.transition) return;
    if (openIncident(row.id)) scheduled('RECOVERING', 'resolve');
    else scheduled('SUSPECTED', 'confirm');
  }
  function reset() {
    clearTimeout(timer);
    timer = undefined;
    commit(initial(now()));
  }

  persist();
  resume();
  return { snapshot, subscribe, subscribeRefresh, monitor, openIncident, create, update, manual, outage, reset };
}

let instance: ReturnType<typeof createDemoStore> | undefined;
export function demoStore() {
  if (!instance) {
    let storage: StorageAccess | undefined;
    try { storage = sessionStorage; } catch { /* Continue in memory. */ }
    instance = createDemoStore(storage);
  }
  return instance;
}

export function demoWindow(range: Range, clock: number) {
  const count = { '1h': 60, '24h': 96, '7d': 168, '30d': 120 }[range];
  const size = ranges[range].bucketMinutes * minute;
  return { count, size, from: clock - count * size };
}

export function* checksInWindow(state: State, id: string, from: number) {
  for (const check of state.checks) {
    const time = Date.parse(check.finishedAt);
    if (check.monitorId === id && time >= from && time < state.clock) yield check;
  }
  yield* seedHistory(state.seed, id, from);
}

const success = (check: Check) => check.outcome === 'HEALTHY' || check.outcome === 'DEGRADED';
const percentile = (sorted: number[], rank: number) => sorted[Math.ceil(sorted.length * rank) - 1] ?? null;

export function overview(state: State, range: Range): Overview {
  const { from } = demoWindow(range, state.clock);
  const samples: number[] = [];
  let completedChecks = 0, successful = 0, gapCount = 0;
  for (const { id } of state.monitors) {
    for (const check of checksInWindow(state, id, from)) {
      if (check.kind !== 'SCHEDULED') continue;
      if (check.outcome === 'GAP') { gapCount++; continue; }
      completedChecks++;
      if (success(check)) {
        successful++;
        if (check.durationMs !== null) samples.push(check.durationMs);
      }
    }
  }
  samples.sort((a, b) => a - b);
  return { to: iso(state.clock), activeMonitorCount: state.monitors.filter((row) => row.status === 'ACTIVE').length,
    openIncidentCount: state.incidents.filter((row) => row.state === 'OPEN').length, metrics: {
      completedChecks, gapCount, p95Ms: percentile(samples, 0.95),
      successRatePct: completedChecks ? Math.round(successful / completedChecks * 10_000) / 100 : null,
    } };
}

export function analytics(state: State, id: string, range: Range): MonitorAnalytics {
  const { from, size, count } = demoWindow(range, state.clock);
  const samples = Array.from({ length: count }, () => [] as number[]);
  for (const check of checksInWindow(state, id, from)) {
    if (check.kind === 'SCHEDULED' && success(check) && check.durationMs !== null) {
      samples[Math.floor((Date.parse(check.finishedAt) - from) / size)].push(check.durationMs);
    }
  }
  return { from: iso(from), to: iso(state.clock), buckets: samples.map((bucket, index) => {
    bucket.sort((a, b) => a - b);
    return { from: iso(from + index * size), to: iso(from + (index + 1) * size),
      metrics: { p50Ms: percentile(bucket, 0.5), p95Ms: percentile(bucket, 0.95) } };
  }) };
}
