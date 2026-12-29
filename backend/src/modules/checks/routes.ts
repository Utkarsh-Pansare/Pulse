import { Router } from 'express';
import type { Pool } from 'pg';
import type { AuthenticatedResponse } from '../../middleware/auth.js';
import { ApiError } from '../../middleware/error.js';
import { checkQuery, readEnum, readId, readPage, rejectReadBody } from '../monitors/routes.js';
import { reserveManual, type RunKind, type RunSlot } from './runs.js';

const kinds = ['SCHEDULED', 'MANUAL'] as const;
const outcomes = ['HEALTHY', 'DEGRADED', 'FAILED', 'GAP'] as const;
const ranges = ['1h', '24h', '7d', '30d'] as const;
const rangeHours = { '1h': 1, '24h': 24, '7d': 168, '30d': 720 };
const pollAfterSeconds = '1';
const maxRateAccounts = 10_000;

type CheckRow = {
  run_id: string;
  monitor_id: string;
  kind: RunKind;
  scheduled_at: Date;
  started_at: Date | null;
  finished_at: Date;
  duration_ms: number | null;
  outcome: typeof outcomes[number];
  http_status: number | null;
  error_kind: string | null;
};

function checkData(row: CheckRow) {
  return {
    runId: row.run_id, monitorId: row.monitor_id, kind: row.kind, scheduledAt: row.scheduled_at,
    startedAt: row.started_at, finishedAt: row.finished_at, durationMs: row.duration_ms,
    outcome: row.outcome, httpStatus: row.http_status, errorKind: row.error_kind,
  };
}

function receipt(row: Pick<RunSlot, 'run_id' | 'monitor_id' | 'kind' | 'state' | 'scheduled_at'>) {
  return { runId: row.run_id, monitorId: row.monitor_id, kind: row.kind, state: row.state, scheduledAt: row.scheduled_at };
}

function notFound() {
  return new ApiError(404, 'NOT_FOUND', 'Monitor or check not found.');
}

// Mounted inside the monitor router, after its session middleware.
export function createChecksRouter(getPool: () => Promise<Pool>, manualCheckLimit: number) {
  const router = Router();
  const windows = new Map<string, { expires: number; count: number }>();

  function takePermit(owner: string, response: AuthenticatedResponse) {
    const now = Date.now();
    for (const [id, window] of windows) {
      if (window.expires > now) break;
      windows.delete(id);
    }
    const window = windows.get(owner);
    if ((window && window.count >= manualCheckLimit) || (!window && windows.size >= maxRateAccounts)) {
      const firstExpiry = windows.values().next().value?.expires ?? now + 60_000;
      response.set('Retry-After', String(Math.max(1, Math.ceil(((window?.expires ?? firstExpiry) - now) / 1000))));
      throw new ApiError(429, 'RATE_LIMITED', 'Try requesting another manual check later.');
    }
    if (window) window.count += 1;
    else windows.set(owner, { expires: now + 60_000, count: 1 });
  }

  router.post('/:id/checks', async (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    rejectReadBody(request);
    const id = readId(request);
    const owner = response.locals.user.id;
    const run = await reserveManual(await getPool(), owner, id, () => takePermit(owner, response));
    response.location(`/api/v1/monitors/${id}/checks/${run.run_id}`)
      .set('Retry-After', pollAfterSeconds).status(202).json({ data: receipt(run) });
  });

  router.get('/:id/checks', async (request, response: AuthenticatedResponse) => {
    checkQuery(request, ['page', 'limit', 'range', 'kind', 'outcome']);
    rejectReadBody(request);
    const id = readId(request);
    const { kind, outcome, range } = request.query;
    const page = readPage(request.query.page, 'page', 1, Number.MAX_SAFE_INTEGER);
    const limit = readPage(request.query.limit, 'limit', 20, 100);
    const window = range === undefined ? '24h' : readEnum(range, ranges, 'range');
    const end = new Date();
    const start = new Date(end.getTime() - rangeHours[window] * 3_600_000);
    const { rows } = await (await getPool()).query<CheckRow>(
      `SELECT history.* FROM monitors m
       LEFT JOIN LATERAL (
         SELECT c.* FROM check_results c WHERE c.monitor_id = m.id
           AND c.finished_at >= $3 AND c.finished_at < $4
           AND ($5::text IS NULL OR c.kind = $5) AND ($6::text IS NULL OR c.outcome = $6)
         ORDER BY c.finished_at DESC, c.run_id DESC LIMIT $7 OFFSET $8
       ) history ON true
       WHERE m.id = $1 AND m.user_id = $2
       ORDER BY history.finished_at DESC, history.run_id DESC`,
      [id, response.locals.user.id, start, end, kind === undefined ? undefined : readEnum(kind, kinds, 'kind'),
        outcome === undefined ? undefined : readEnum(outcome, outcomes, 'outcome'), limit + 1,
        (BigInt(page - 1) * BigInt(limit)).toString()],
    );
    if (!rows.length) throw notFound();
    const data = rows.slice(0, limit).filter((row) => row.run_id !== null).map(checkData);
    response.json({ data, meta: { page, limit, hasNext: rows.length > limit } });
  });

  router.get('/:id/checks/:runId', async (request, response: AuthenticatedResponse) => {
    checkQuery(request);
    rejectReadBody(request);
    const id = readId(request);
    const runId = readId(request, 'runId');
    const { rows: [run] } = await (await getPool()).query<CheckRow & { state: RunSlot['state'] | null }>(
      `SELECT COALESCE(c.run_id, r.run_id) AS run_id, m.id AS monitor_id, COALESCE(c.kind, r.kind) AS kind,
         COALESCE(c.scheduled_at, r.scheduled_at) AS scheduled_at, c.started_at, c.finished_at,
         c.duration_ms, c.outcome, c.http_status, c.error_kind, r.state
       FROM monitors m
       LEFT JOIN check_results c ON c.monitor_id = m.id AND c.run_id = $2
       LEFT JOIN monitor_runs r ON c.run_id IS NULL AND r.monitor_id = m.id AND r.run_id = $2 AND r.kind = 'MANUAL'
       WHERE m.id = $1 AND m.user_id = $3 AND (c.run_id IS NOT NULL OR r.run_id IS NOT NULL)`,
      [id, runId, response.locals.user.id],
    );
    if (!run) throw notFound();
    if (run.state) {
      response.set('Retry-After', pollAfterSeconds).status(202).json({ data: receipt({ ...run, state: run.state }) });
      return;
    }
    response.json({ data: checkData(run) });
  });

  return router;
}
