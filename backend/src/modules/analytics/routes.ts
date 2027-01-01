import { Router, type Request } from 'express';
import type { Pool } from 'pg';
import type { AuthConfig } from '../../config/env.js';
import { requireSession, type AuthenticatedResponse } from '../../middleware/auth.js';
import { ApiError } from '../../middleware/error.js';
import { healthStates } from '../monitors/queries.js';
import { checkQuery, readEnum, readId, rejectReadBody } from '../monitors/routes.js';
import { monitorSummaryQuery, overviewQuery, type MetricsRow, type OverviewRow, type PeriodRow } from './queries.js';
import { analyticsRanges, analyticsWindow } from './window.js';

function readWindow(request: Request) {
  rejectReadBody(request);
  checkQuery(request, ['range']);
  const range = request.query.range === undefined ? '24h' : readEnum(request.query.range, analyticsRanges, 'range');
  return analyticsWindow(range, Date.now());
}

function metrics(row: MetricsRow) {
  return {
    completedChecks: Number(row.completed_checks),
    failedChecks: Number(row.failed_checks),
    gapCount: Number(row.gap_count),
    successRatePct: row.success_rate_pct,
    p50Ms: row.latency_percentiles?.[0] ?? null,
    p95Ms: row.latency_percentiles?.[1] ?? null,
    p99Ms: row.latency_percentiles?.[2] ?? null,
    observedIncidentMs: row.observed_incident_ms,
  };
}

export function createAnalyticsRouter(getPool: () => Promise<Pool>, auth: AuthConfig) {
  const router = Router();
  const authenticate = requireSession(getPool, auth);

  router.get('/analytics/overview', authenticate, async (request, response: AuthenticatedResponse) => {
    const window = readWindow(request);
    const { rows: [row] } = await (await getPool()).query<OverviewRow>(overviewQuery(response.locals.user.id, window));
    response.json({ data: {
      from: window.from,
      to: window.to,
      activeMonitorCount: Number(row.active_monitor_count),
      countsByHealth: Object.fromEntries(healthStates.map((health) => [health, row.counts_by_health[health] ?? 0])),
      staleCount: Number(row.stale_count),
      openIncidentCount: Number(row.open_incident_count),
      metrics: metrics(row),
    } });
  });

  router.get('/monitors/:id/analytics', authenticate, async (request, response: AuthenticatedResponse) => {
    const monitorId = readId(request).toLowerCase();
    const window = readWindow(request);
    const query = monitorSummaryQuery(response.locals.user.id, monitorId, window);
    const { rows: [summary, ...buckets] } = await (await getPool()).query<PeriodRow>(query);
    if (!summary) throw new ApiError(404, 'NOT_FOUND', 'Monitor not found.');

    response.json({ data: {
      monitorId,
      from: window.from,
      to: window.to,
      metrics: metrics(summary),
      buckets: buckets.map((row) => ({ from: row.range_start, to: row.range_end, metrics: metrics(row) })),
    } });
  });

  return router;
}
