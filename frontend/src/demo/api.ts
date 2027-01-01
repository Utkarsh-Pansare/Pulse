import { ApiError } from '../services/api';
import { ranges, type List, type MonitorSettings, type MonitorStatus, type Range } from '../services/types';
import { demoTargets } from './seed';
import { analytics, checksInWindow, demoStore, demoWindow, overview } from './store';

function paginate<T>(rows: T[], query: URLSearchParams): List<T> {
  const page = Math.max(1, Number(query.get('page')) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.get('limit')) || 20));
  return { data: rows.slice((page - 1) * limit, page * limit), meta: { page, limit, hasNext: rows.length > page * limit } };
}

function settings(input: Record<string, unknown>) {
  const patch: Partial<MonitorSettings> = {};
  if (typeof input.name === 'string' && input.name.trim() && [...input.name].length <= 100) patch.name = input.name.trim();
  if (input.priority === 'CRITICAL' || input.priority === 'STANDARD' || input.priority === 'LOW') patch.priority = input.priority;
  if (input.schedulingMode === 'FIXED' || input.schedulingMode === 'ADAPTIVE' || input.schedulingMode === 'PRIORITY') {
    patch.schedulingMode = input.schedulingMode;
  }
  if (typeof input.latencyThresholdMs === 'number' && Number.isInteger(input.latencyThresholdMs)
    && input.latencyThresholdMs >= 1 && input.latencyThresholdMs <= 1999) patch.latencyThresholdMs = input.latencyThresholdMs;
  if (typeof input.notificationsEnabled === 'boolean') patch.notificationsEnabled = input.notificationsEnabled;
  return patch;
}

export async function demoRequest<T>(path: string, options: RequestInit = {}) {
  options.signal?.throwIfAborted();
  const { pathname, searchParams: query } = new URL(path, 'https://pulse.example');
  const method = options.method ?? 'GET';
  const store = demoStore();
  const state = store.snapshot();
  const rangeValue = query.get('range') ?? '24h';
  const range = Object.hasOwn(ranges, rangeValue) ? rangeValue as Range : '24h';
  const response = (body: unknown, status = 200, location: string | null = null, retryAfterMs?: number) =>
    ({ body: body as T, status, location, retryAfterMs });
  const data = (value: unknown) => response({ data: value });
  const matches = (field: string, value: string) => !query.has(field) || query.get(field) === value;

  if (method === 'GET' && pathname === '/analytics/overview') return data(overview(state, range));
  if (method === 'GET' && pathname === '/incidents') {
    const rows = state.incidents.filter((row) => matches('state', row.state) && matches('monitorId', row.monitorId))
      .sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt));
    return response(paginate(rows, query));
  }
  if (method === 'GET' && pathname === '/notifications') {
    return response(paginate(state.notifications.filter((row) => matches('state', row.state)
      && matches('incidentId', row.incidentId)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), query));
  }
  const incidentId = /^\/incidents\/([^/]+)$/.exec(pathname)?.[1];
  if (method === 'GET' && incidentId) {
    const incident = state.incidents.find((row) => row.id === incidentId);
    if (incident) return data(incident);
    throw new ApiError(404, 'Incident not found.');
  }
  if (method === 'GET' && pathname === '/monitors') {
    return response(paginate(state.monitors.filter((row) => matches('priority', row.priority) && matches('health', row.health)
      && (query.has('status') ? matches('status', row.status) : row.status !== 'ARCHIVED')), query));
  }

  const input = typeof options.body === 'string' ? JSON.parse(options.body) as Record<string, unknown> : {};
  if (method === 'POST' && pathname === '/monitors') {
    if (!demoTargets.some((target) => target === input.url)) throw new ApiError(400, 'Choose a fictional endpoint.');
    const patch = settings(input);
    if (Object.keys(patch).length !== 5) throw new ApiError(400, 'Complete the monitor settings.');
    return response({ data: store.create({ ...patch as MonitorSettings, url: input.url as string }) }, 201);
  }

  const match = /^\/monitors\/([^/]+)(?:\/(status|analytics|checks)(?:\/([^/]+))?)?$/.exec(pathname);
  if (match) {
    const [, id, resource, runId] = match;
    const row = store.monitor(id);
    if (!row) throw new ApiError(404, 'Monitor not found.');
    if (method === 'GET' && !resource) return data(row);
    if (method === 'GET' && resource === 'analytics' && !runId) return data(analytics(state, id, range));
    if (method === 'GET' && resource === 'checks') {
      if (runId) {
        const check = state.checks.find((item) => item.monitorId === id && item.runId === runId);
        if (!check) throw new ApiError(404, 'Check not found.');
        return data(check);
      }
      const rows = Array.from(checksInWindow(state, id, demoWindow(range, state.clock).from))
        .filter((check) => matches('kind', check.kind) && matches('outcome', check.outcome));
      return response(paginate(rows, query));
    }
    if (method === 'POST' && resource === 'checks' && !runId) {
      if (row.status !== 'ACTIVE') throw new ApiError(409, 'Resume this monitor to run a check.');
      const check = store.manual(row);
      return response({ data: { monitorId: id, runId: check.runId, kind: 'MANUAL', state: 'PENDING' } },
        202, `/api/v1/monitors/${id}/checks/${check.runId}`, 180);
    }
    if (method === 'PATCH' && !runId && (!resource || resource === 'status')) {
      if (row.status === 'ARCHIVED') throw new ApiError(409, 'This monitor has been archived.', 'INVALID_TRANSITION');
      if (!resource) return data(store.update(row, settings(input)));
      const status = input.status as MonitorStatus;
      if (status !== 'ACTIVE' && status !== 'PAUSED' && status !== 'ARCHIVED') throw new ApiError(400, 'Invalid status.');
      if (status === 'ARCHIVED' && store.openIncident(id)) throw new ApiError(409, 'Open incident.', 'OPEN_INCIDENT');
      if (row.health === 'SUSPECTED' || row.health === 'RECOVERING') {
        throw new ApiError(409, 'Wait for the current simulation to finish before changing monitor status.');
      }
      return data(store.update(row, { status }));
    }
  }
  throw new ApiError(404, 'This action is unavailable in the interactive demo.');
}
