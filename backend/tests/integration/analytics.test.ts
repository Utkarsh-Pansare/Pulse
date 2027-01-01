import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, QueryConfig } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { monitorSummaryQuery, overviewQuery } from '../../src/modules/analytics/queries.js';
import { analyticsWindow } from '../../src/modules/analytics/window.js';
import { signSession } from '../../src/modules/auth/session.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const overview = '/api/v1/analytics/overview';
const summary = (id: string) => `/api/v1/monitors/${id}/analytics`;
const end = Date.parse('2026-03-30T06:17:31.456Z');
const hourMs = 3_600_000;
const from = end - hourMs;
const at = (ms: number) => new Date(from + ms).toISOString();
const timeout = 30_000;

const emptyMetrics = {
  completedChecks: 0, failedChecks: 0, gapCount: 0, successRatePct: null,
  p50Ms: null, p95Ms: null, p99Ms: null, observedIncidentMs: 0,
};
const emptyHealth = { UNKNOWN: 0, HEALTHY: 0, DEGRADED: 0, SUSPECTED: 0, DOWN: 0, RECOVERING: 0 };

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Actual Loops'?: number;
  'Actual Rows'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: PlanNode[];
};
type Explain = {
  'QUERY PLAN': Array<{ Plan: PlanNode; 'Planning Time': number; 'Execution Time': number }>;
};

function planScans(node: PlanNode): string[] {
  const scans = (node.Plans ?? []).flatMap(planScans);
  const relation = node['Relation Name'];
  const index = node['Index Name'];
  if (!relation && !index) return scans;
  const condition = node['Index Cond']?.includes('monitor_id') ? ', monitor bound' : '';
  const source = relation && index ? `${relation} via ${index}` : relation ?? index;
  return [`${node['Node Type']} ${source} (${node['Actual Rows']} rows × ${node['Actual Loops']} loops${condition})`, ...scans];
}

describe('owner-scoped analytics on pulse_test', () => {
  const owners = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [owner, other, empty, planOwner] = owners;
  const [primary, secondary, current, paused, archived, foreign] = Array.from({ length: 6 }, () => randomUUID());
  const planMonitors = Array.from({ length: 4 }, () => randomUUID());
  let pool: Pool;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    vi.spyOn(Date, 'now').mockReturnValue(end);
    pool = await createTestPool();
    api = request(createApp({ auth, getPool: async () => pool }));
    await pool.query(
      `INSERT INTO users (id, name, email, password_hash)
       SELECT id, 'Analytics fixture', id::text || '@example.test', 'fixture'
       FROM unnest($1::uuid[]) AS fixture(id)`,
      [owners],
    );
    const monitors = [
      { id: primary, user_id: owner, status: 'ACTIVE', health: 'DOWN', last_check_at: at(70_000), next_check_at: at(hourMs + 5000) },
      { id: secondary, user_id: owner, status: 'ACTIVE', health: 'DEGRADED', last_check_at: at(180_000), next_check_at: at(hourMs - 2000) },
      { id: current, user_id: owner, status: 'ACTIVE', health: 'UNKNOWN', last_check_at: at(-10_000), next_check_at: at(hourMs - 1999) },
      { id: paused, user_id: owner, status: 'PAUSED', health: 'RECOVERING' },
      { id: archived, user_id: owner, status: 'ARCHIVED', health: 'DEGRADED' },
      { id: foreign, user_id: other, status: 'ACTIVE', health: 'HEALTHY', next_check_at: at(0) },
      ...planMonitors.map((id) => ({
        id, user_id: planOwner, status: 'ACTIVE', health: 'HEALTHY',
        last_check_at: at(3_450_000), next_check_at: at(hourMs + 5000),
      })),
    ];
    await pool.query(
      `INSERT INTO monitors (id, user_id, status, health, last_check_at, next_check_at, name, url,
          priority, scheduling_mode, latency_threshold_ms)
       SELECT f.*, 'Analytics fixture', 'http://127.0.0.1:4000/healthy', 'STANDARD', 'FIXED', 500
       FROM jsonb_to_recordset($1::jsonb) AS f(
         id uuid, user_id uuid, status text, health text, last_check_at timestamptz, next_check_at timestamptz
       )`,
      [JSON.stringify(monitors)],
    );

    const check = (monitor_id: string, ms: number, outcome: string, duration_ms: number | null, kind = 'SCHEDULED') => ({
      run_id: randomUUID(), monitor_id, finished_at: at(ms), outcome, duration_ms, kind,
    });
    const checks = [
      check(primary, -1, 'HEALTHY', 2),
      check(primary, 0, 'HEALTHY', 100),
      check(primary, 59_999, 'HEALTHY', 200),
      check(primary, 60_000, 'DEGRADED', 900),
      check(primary, 60_000, 'HEALTHY', 1, 'MANUAL'),
      check(primary, 120_000, 'FAILED', 2000),
      check(primary, 130_000, 'GAP', null),
      check(primary, hourMs, 'DEGRADED', 1900),
      check(secondary, 180_000, 'FAILED', 2000),
      check(current, -10_000, 'GAP', null),
      check(current, 300_000, 'GAP', null, 'MANUAL'),
      check(paused, hourMs - 1, 'HEALTHY', 250),
      check(archived, 10_000, 'DEGRADED', 600),
      check(foreign, 4000, 'HEALTHY', 5),
    ];
    await pool.query(
      `INSERT INTO check_results (run_id, monitor_id, revision, kind, scheduled_at, started_at,
          finished_at, duration_ms, outcome, http_status, error_kind)
       SELECT run_id, monitor_id, 1, kind, finished_at,
         finished_at - duration_ms * interval '1 millisecond', finished_at, duration_ms, outcome,
         CASE WHEN outcome IN ('HEALTHY', 'DEGRADED') THEN 200 END,
         CASE outcome WHEN 'FAILED' THEN 'TIMEOUT' WHEN 'GAP' THEN 'INTERRUPTED' END
       FROM jsonb_to_recordset($1::jsonb) AS f(
         run_id uuid, monitor_id uuid, finished_at timestamptz, outcome text, duration_ms integer, kind text
       )`,
      [JSON.stringify(checks)],
    );

    const incident = (monitor_id: string, start: number, finish: number | null, recovering?: number) => ({
      id: randomUUID(), monitor_id, start_at: at(start), end_at: finish === null ? null : at(finish),
      recovery_at: recovering === undefined ? undefined : at(recovering),
    });
    const incidents = [
      incident(primary, -10_000, 90_000),
      incident(primary, hourMs - 30_000, null),
      incident(secondary, 10_000, 40_000),
      incident(paused, -60_000, null, 30_000),
      incident(archived, 8000, 68_000),
      incident(foreign, -1000, null),
      ...planMonitors.map((id) => incident(id, -10_000, 90_000)),
    ];
    await pool.query(
      `INSERT INTO incidents (id, monitor_id, first_failure_at, confirmed_at, recovery_started_at, resolved_at, cause)
       SELECT id, monitor_id, start_at, start_at + interval '1 millisecond',
         COALESCE(recovery_at, end_at - interval '1 millisecond'), end_at, 'TIMEOUT'
       FROM jsonb_to_recordset($1::jsonb) AS f(
         id uuid, monitor_id uuid, start_at timestamptz, end_at timestamptz, recovery_at timestamptz
       )`,
      [JSON.stringify(incidents)],
    );
  }, timeout);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!pool) return;
    try {
      for (const table of ['check_results', 'incidents']) {
        await pool.query(
          `DELETE FROM ${table} WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1::uuid[]))`,
          [owners],
        );
      }
      await pool.query('DELETE FROM monitors WHERE user_id = ANY($1::uuid[])', [owners]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]);
    } finally {
      await pool.end();
    }
  }, timeout);

  function read(path: string, account = owner) {
    return api.get(path).set('Cookie', `pulse_session=${signSession(auth, account, 0)}`);
  }

  it('uses the account scope and aggregates raw observations with one data query per endpoint', async () => {
    const query = vi.spyOn(pool, 'query');
    try {
      const { body: { data } } = await read(`${overview}?range=1h`).expect(200).expect('Cache-Control', 'no-store');
      expect(query).toHaveBeenCalledTimes(2);
      expect(data).toEqual({
        from: at(0), to: at(hourMs),
        activeMonitorCount: 3, staleCount: 2, openIncidentCount: 2,
        countsByHealth: { ...emptyHealth, UNKNOWN: 1, DEGRADED: 1, DOWN: 1 },
        metrics: {
          completedChecks: 5, failedChecks: 2, gapCount: 1, successRatePct: 60,
          p50Ms: 200, p95Ms: 900, p99Ms: 900, observedIncidentMs: 150_000,
        },
      });
      query.mockClear();
      await read(`${summary(primary)}?range=1h`).expect(200);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      query.mockRestore();
    }

    const { body: { data: otherData } } = await read(`${overview}?range=1h`, other).expect(200);
    expect(otherData).toMatchObject({
      activeMonitorCount: 1, staleCount: 1, openIncidentCount: 1,
      metrics: { completedChecks: 1, p95Ms: 5, observedIncidentMs: hourMs },
    });
    for (const [id, isStale] of [[primary, true], [secondary, true], [current, false], [paused, false]] as const) {
      const { body } = await read(`/api/v1/monitors/${id}`).expect(200);
      expect(body.data.isStale).toBe(isStale);
    }
  }, timeout);

  it('includes the lower boundary, assigns exact bucket edges, and clips incident intervals independently', async () => {
    const { body: { data } } = await read(`${summary(primary)}?range=1h`).expect(200).expect('Cache-Control', 'no-store');
    expect(data).toMatchObject({
      monitorId: primary, from: at(0), to: at(hourMs),
      metrics: {
        completedChecks: 4, failedChecks: 1, gapCount: 1, successRatePct: 75,
        p50Ms: 200, p95Ms: 900, p99Ms: 900, observedIncidentMs: 120_000,
      },
    });
    expect(data.buckets).toHaveLength(60);
    expect(data.buckets[0]).toEqual({
      from: at(0), to: at(60_000),
      metrics: { ...emptyMetrics, completedChecks: 2, successRatePct: 100, p50Ms: 100, p95Ms: 200, p99Ms: 200, observedIncidentMs: 60_000 },
    });
    expect(data.buckets[1]).toEqual({
      from: at(60_000), to: at(120_000),
      metrics: { ...emptyMetrics, completedChecks: 1, successRatePct: 100, p50Ms: 900, p95Ms: 900, p99Ms: 900, observedIncidentMs: 30_000 },
    });
    expect(data.buckets[2].metrics).toEqual({
      ...emptyMetrics, completedChecks: 1, failedChecks: 1, gapCount: 1, successRatePct: 0,
    });
    expect(data.buckets[3].metrics).toEqual(emptyMetrics);
    expect(data.buckets[59].metrics).toEqual({ ...emptyMetrics, observedIncidentMs: 30_000 });
  }, timeout);

  it.each([
    ['1h', 60, 1], ['24h', 96, 15], ['7d', 168, 60], ['30d', 120, 360],
  ] as const)('returns chronological %s buckets anchored to the window', async (range, count, minutes) => {
    const { body: { data } } = await read(`${summary(primary)}?range=${range}`).expect(200);
    const width = minutes * 60_000;
    const start = end - count * width;
    expect(data.from).toBe(new Date(start).toISOString());
    expect(data.to).toBe(at(hourMs));
    expect(data.buckets.map((bucket: { from: string; to: string }) => [bucket.from, bucket.to])).toEqual(
      Array.from({ length: count }, (_, index) => [
        new Date(start + index * width).toISOString(), new Date(start + (index + 1) * width).toISOString(),
      ]),
    );
    expect(data.metrics.completedChecks).toBe(range === '1h' ? 4 : 5);
  }, timeout);

  it('defaults both endpoints to 24h and returns zero counts and null samples for empty data', async () => {
    const { body: { data } } = await read(overview, empty).expect(200);
    expect(data).toEqual({
      from: new Date(end - 24 * hourMs).toISOString(), to: at(hourMs), activeMonitorCount: 0,
      countsByHealth: emptyHealth, staleCount: 0, openIncidentCount: 0, metrics: emptyMetrics,
    });
    const { body } = await read(summary(current)).expect(200);
    expect(body.data.from).toBe(data.from);
    expect(body.data.buckets).toHaveLength(96);
    expect(body.data.buckets[95].metrics).toEqual(emptyMetrics);
    expect(body.data.metrics).toEqual({ ...emptyMetrics, gapCount: 1 });
  }, timeout);

  it('includes owned paused and archived history and the last millisecond before the exclusive end', async () => {
    const { body } = await read(`${summary(paused)}?range=1h`).expect(200);
    expect(body.data.metrics).toEqual({
      ...emptyMetrics, completedChecks: 1, successRatePct: 100, p50Ms: 250, p95Ms: 250, p99Ms: 250,
      observedIncidentMs: hourMs,
    });
    expect(body.data.buckets[59].metrics).toMatchObject({ completedChecks: 1, observedIncidentMs: 60_000 });
    const { body: archivedBody } = await read(`${summary(archived)}?range=1h`).expect(200);
    expect(archivedBody.data.metrics).toMatchObject({ completedChecks: 1, p95Ms: 600, observedIncidentMs: 60_000 });
  }, timeout);

  it('requires a session and rejects foreign IDs and unsupported inputs', async () => {
    await api.get(overview).expect(401);
    await api.get(summary(primary)).expect(401);
    for (const id of [foreign, randomUUID()]) {
      const { body } = await read(summary(id)).expect(404);
      expect(body.error.code).toBe('NOT_FOUND');
    }
    await read(summary('not-a-uuid')).expect(400);
    for (const path of [overview, summary(primary)]) {
      for (const query of ['?range=2h', '?range=', '?range=1h&range=24h', '?range%5B%5D=1h', `?ownerId=${other}`]) {
        await read(path + query).expect(400);
      }
      await read(path).send({ range: '1h' }).expect(400);
    }
  }, timeout);

  it('records EXPLAIN ANALYZE and buffer observations for both production queries', async () => {
    await pool.query(
      `INSERT INTO check_results (run_id, monitor_id, revision, kind, scheduled_at, started_at,
          finished_at, duration_ms, outcome, http_status)
       SELECT gen_random_uuid(), monitor_id, 1, 'SCHEDULED', finish, finish - interval '1 second',
         finish, 50 + sample % 100, CASE WHEN sample % 4 = 0 THEN 'DEGRADED' ELSE 'HEALTHY' END, 200
       FROM unnest($1::uuid[]) AS fixture(monitor_id) CROSS JOIN generate_series(0, 179) AS samples(sample)
       CROSS JOIN LATERAL (SELECT $2::timestamptz + sample * interval '20 seconds' AS finish) AS timing`,
      [planMonitors, new Date(from)],
    );
    const window = analyticsWindow('1h', end);
    const cases: Array<{ label: string; query: QueryConfig; monitors: number }> = [
      { label: 'overview', query: overviewQuery(planOwner, window), monitors: 4 },
      { label: 'monitor', query: monitorSummaryQuery(planOwner, planMonitors[0], window), monitors: 1 },
    ];
    for (const { label, query, monitors } of cases) {
      const { rows: [row] } = await pool.query<Explain>({
        ...query, text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.text}`,
      });
      const [explain] = row['QUERY PLAN'];
      const scans = planScans(explain.Plan);
      expect(scans.some((scan) => scan.includes('check_results'))).toBe(true);
      expect(scans.some((scan) => scan.includes('incidents'))).toBe(true);
      console.log(`Phase 09 plan ${label} ${JSON.stringify({
        monitors, scheduledChecks: monitors * 180, incidents: monitors,
        planningMs: explain['Planning Time'], executionMs: explain['Execution Time'],
        sharedHits: explain.Plan['Shared Hit Blocks'] ?? 0, sharedReads: explain.Plan['Shared Read Blocks'] ?? 0,
        tempReads: explain.Plan['Temp Read Blocks'] ?? 0, tempWrites: explain.Plan['Temp Written Blocks'] ?? 0, scans,
      })}`);
    }
  }, timeout);
});
