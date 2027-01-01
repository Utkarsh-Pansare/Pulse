import type { QueryConfig } from 'pg';
import { coverageGapSql, type healthStates } from '../monitors/queries.js';
import type { AnalyticsWindow } from './window.js';

export type MetricsRow = {
  completed_checks: string;
  failed_checks: string;
  gap_count: string;
  success_rate_pct: number | null;
  latency_percentiles: number[] | null;
  observed_incident_ms: number;
};

export type OverviewRow = MetricsRow & {
  active_monitor_count: string;
  counts_by_health: Partial<Record<typeof healthStates[number], number>>;
  stale_count: string;
  open_incident_count: string;
};

export type PeriodRow = MetricsRow & { range_start: Date; range_end: Date };

const successful = "outcome IN ('HEALTHY', 'DEGRADED')";
const completed = "count(*) FILTER (WHERE outcome <> 'GAP')";
const checkMetricsSql = `
  ${completed} AS completed_checks,
  count(*) FILTER (WHERE outcome = 'FAILED') AS failed_checks,
  count(*) FILTER (WHERE outcome = 'GAP') AS gap_count,
  (100.0 * count(*) FILTER (WHERE ${successful}) / NULLIF(${completed}, 0))::double precision AS success_rate_pct,
  percentile_disc(ARRAY[0.5, 0.95, 0.99]) WITHIN GROUP (ORDER BY duration_ms)
    FILTER (WHERE ${successful}) AS latency_percentiles`;

function incidentDurationSql(start: string, end: string) {
  return `COALESCE(round(1000 * SUM(EXTRACT(EPOCH FROM
    LEAST(COALESCE(i.resolved_at, ${end}), ${end}) - GREATEST(i.first_failure_at, ${start})
  ))), 0)::double precision`;
}

export function overviewQuery(ownerId: string, { from, to }: AnalyticsWindow): QueryConfig {
  return {
    text: `WITH active_monitors AS (
      SELECT id, health, last_check_at, next_check_at FROM monitors WHERE user_id = $1 AND status = 'ACTIVE'
    ), health_counts AS (
      SELECT health, count(*) AS monitor_count,
        count(*) FILTER (WHERE date_trunc('milliseconds', next_check_at) <= $3::timestamptz - interval '2 seconds'
          OR ${coverageGapSql}) AS stale_count
      FROM active_monitors monitors GROUP BY health
    ), monitor_metrics AS (
      SELECT COALESCE(sum(monitor_count), 0)::bigint AS active_monitor_count,
        COALESCE(jsonb_object_agg(health, monitor_count), '{}'::jsonb) AS counts_by_health,
        COALESCE(sum(stale_count), 0)::bigint AS stale_count
      FROM health_counts
    ), check_metrics AS (
      SELECT ${checkMetricsSql}
      FROM check_results c
      WHERE c.monitor_id = ANY(ARRAY(SELECT id FROM active_monitors))
        AND c.kind = 'SCHEDULED' AND c.finished_at >= $2 AND c.finished_at < $3
    ), incident_metrics AS (
      SELECT ${incidentDurationSql('$2::timestamptz', '$3::timestamptz')} AS observed_incident_ms
      FROM incidents i
      WHERE i.monitor_id = ANY(ARRAY(SELECT id FROM active_monitors))
        AND i.first_failure_at < $3 AND (i.resolved_at IS NULL OR i.resolved_at > $2)
    )
    SELECT monitor_metrics.*, check_metrics.*, incident_metrics.observed_incident_ms,
      (SELECT count(*) FROM monitors m JOIN incidents i ON i.monitor_id = m.id
       WHERE m.user_id = $1 AND i.resolved_at IS NULL) AS open_incident_count
    FROM monitor_metrics CROSS JOIN check_metrics CROSS JOIN incident_metrics`,
    values: [ownerId, from, to],
  };
}

export function monitorSummaryQuery(
  ownerId: string, monitorId: string, { from, to, bucketMs, bucketCount }: AnalyticsWindow,
): QueryConfig {
  return {
    text: `WITH owned_monitor AS (
      SELECT id FROM monitors WHERE user_id = $1 AND id = $2
    ), periods AS (
      SELECT -1 AS bucket_index, $3::timestamptz AS range_start, $4::timestamptz AS range_end
      UNION ALL
      SELECT bucket_index, $3 + interval '1 millisecond' * $5::integer * bucket_index,
        $3 + interval '1 millisecond' * $5::integer * (bucket_index + 1)
      FROM generate_series(0, $6::integer - 1) AS bucket(bucket_index)
    ), window_checks AS (
      SELECT c.outcome, c.duration_ms,
        floor(EXTRACT(EPOCH FROM (c.finished_at - $3::timestamptz)) * 1000 / $5::integer)::integer AS bucket_index
      FROM check_results c
      WHERE c.monitor_id = (SELECT id FROM owned_monitor)
        AND c.kind = 'SCHEDULED' AND c.finished_at >= $3 AND c.finished_at < $4
    ), check_metrics AS (
      SELECT COALESCE(bucket_index, -1) AS bucket_index, ${checkMetricsSql}
      FROM window_checks GROUP BY GROUPING SETS ((), (bucket_index))
    ), overlapping_incidents AS (
      SELECT i.first_failure_at, i.resolved_at FROM incidents i
      WHERE i.monitor_id = (SELECT id FROM owned_monitor)
        AND i.first_failure_at < $4 AND (i.resolved_at IS NULL OR i.resolved_at > $3)
    ), incident_metrics AS (
      SELECT p.bucket_index, ${incidentDurationSql('p.range_start', 'p.range_end')} AS observed_incident_ms
      FROM periods p JOIN overlapping_incidents i
        ON i.first_failure_at < p.range_end AND (i.resolved_at IS NULL OR i.resolved_at > p.range_start)
      GROUP BY p.bucket_index
    )
    SELECT p.range_start, p.range_end,
      COALESCE(c.completed_checks, 0) AS completed_checks, COALESCE(c.failed_checks, 0) AS failed_checks,
      COALESCE(c.gap_count, 0) AS gap_count, c.success_rate_pct, c.latency_percentiles,
      COALESCE(i.observed_incident_ms, 0) AS observed_incident_ms
    FROM owned_monitor CROSS JOIN periods p
    LEFT JOIN check_metrics c USING (bucket_index)
    LEFT JOIN incident_metrics i USING (bucket_index)
    ORDER BY p.bucket_index`,
    values: [ownerId, monitorId, from, to, bucketMs, bucketCount],
  };
}
