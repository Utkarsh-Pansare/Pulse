import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import { applyCheck } from '../../src/modules/checks/apply.js';
import { claimRun, reserveManual } from '../../src/modules/checks/runs.js';
import { dispatchChecks } from '../../src/scheduling/dispatch.js';
import type { Priority, SchedulingMode } from '../../src/scheduling/policy.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const base = '/api/v1/monitors';
const timeout = 30_000;
const cookie = (id: string) => `pulse_session=${signSession(auth, id, 0)}`;

describe('check reservations and history on pulse_test', () => {
  let pool: Pool;
  let api: ReturnType<typeof request>;
  const owner = randomUUID();
  const other = randomUUID();

  beforeAll(async () => {
    pool = await createTestPool();
    api = request(createApp({ getPool: async () => pool, auth, manualCheckLimit: 1 }));
    await pool.query(
      `INSERT INTO users (id, name, email, password_hash) VALUES ($1,'Check fixture',$2,'fixture'), ($3,'Check fixture',$4,'fixture')`,
      [owner, `${owner}@example.test`, other, `${other}@example.test`],
    );
  }, timeout);

  afterAll(async () => {
    if (!pool) return;
    const owners = [owner, other];
    try {
      for (const table of ['notifications', 'incident_events']) {
        await pool.query(
          `DELETE FROM ${table} WHERE incident_id IN (
             SELECT i.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.user_id = ANY($1)
           )`, [owners],
        );
      }
      await pool.query('DELETE FROM incidents WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1))', [owners]);
      await pool.query('DELETE FROM check_results WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1))', [owners]);
      await pool.query('DELETE FROM monitor_runs WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1))', [owners]);
      await pool.query('DELETE FROM monitors WHERE user_id = ANY($1)', [owners]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [owners]);
    } finally {
      await pool.end();
    }
  }, timeout);

  async function monitor(account = owner) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms, next_check_at)
       VALUES ($1, $2, 'Check fixture', 'http://127.0.0.1:4000/healthy', 'STANDARD', 'ADAPTIVE', 500,
         clock_timestamp() + interval '1 hour')`,
      [id, account],
    );
    return id;
  }

  function post(id: string, account = owner) {
    return api.post(`${base}/${id}/checks`).set('Cookie', cookie(account)).set('Origin', auth.appOrigin);
  }

  function read(path: string, account = owner) {
    return api.get(path).set('Cookie', cookie(account));
  }

  async function scheduledSlot(id: string) {
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, dispatch_attempt)
       VALUES ($1, $2, 1, 'SCHEDULED', clock_timestamp(), 1)`, [id, runId],
    );
    return runId;
  }

  async function schedulingState(id: string) {
    const { rows: [row] } = await pool.query(
      'SELECT health, healthy_streak, first_failure_at, last_check_at, next_check_at FROM monitors WHERE id = $1', [id],
    );
    return row;
  }

  async function seedDue(mode: SchedulingMode, tick: Date, fixtures: Array<[Priority, number]>) {
    const ids = fixtures.map(() => randomUUID());
    await pool.query(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms, next_check_at)
       SELECT fixture.id, $1, 'Ordering fixture', 'http://127.0.0.1:4000/healthy', fixture.priority, $2, 500,
         $3::timestamptz + fixture.offset_ms * interval '1 millisecond'
       FROM unnest($4::uuid[], $5::text[], $6::integer[]) AS fixture(id, priority, offset_ms)`,
      [owner, mode, tick, ids, fixtures.map(([priority]) => priority), fixtures.map(([, offset]) => offset)],
    );
    return ids;
  }

  async function dispatchOrder(ids: string[], tick?: Date, backlog = 0) {
    const dispatched: string[] = [];
    await dispatchChecks(pool, {
      isPaused: async () => false,
      getJobCounts: async () => ({ waiting: backlog }),
      getJobState: async () => 'unknown',
      addBulk: async (jobs) => {
        dispatched.push(...jobs.map(({ data }) => data.runId));
        return [];
      },
    }, { rate: backlog ? 1 : 50, leaseMs: 10_000, priorityAgingMs: 5000, monitorIds: ids }, tick);
    const { rows } = await pool.query<{ monitor_id: string; run_id: string }>(
      'SELECT monitor_id, run_id FROM monitor_runs WHERE run_id = ANY($1::uuid[])', [dispatched],
    );
    const monitors = new Map(rows.map(({ run_id, monitor_id }) => [run_id, monitor_id]));
    return dispatched.map((runId) => monitors.get(runId));
  }

  it.each(['claim', 'pause'] as const)('discards a stale missing-job decision after a monitor %s during lookup', async race => {
    const { rows: [time] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const [id] = await seedDue('PRIORITY', time.now, [['STANDARD', 0]]);
    const options = { monitorIds: [id], rate: 20, priorityAgingMs: 5000, leaseMs: 10_000 };
    const additions: string[] = [];
    let runId = '';
    let claimedToken: string | undefined;
    const queue = {
      isPaused: async () => false, getJobCounts: async () => ({ waiting: 0 }),
      async getJobState(): Promise<'unknown'> {
        if (race === 'claim') {
          const claimed = await claimRun(pool, runId, 1, options.leaseMs);
          claimedToken = claimed?.token;
          expect(Boolean(claimedToken)).toBe(true);
        } else {
          await pool.query("UPDATE monitors SET status = 'PAUSED', next_check_at = NULL, revision = revision + 1 WHERE id = $1", [id]);
        }
        return 'unknown';
      },
      addBulk: async (jobs: { data: { runId: string } }[]) => {
        additions.push(...jobs.map(job => job.data.runId));
        return [];
      },
    };
    await dispatchChecks(pool, queue, options, time.now);
    [runId] = additions;
    const { rows: [slot] } = await pool.query<{ dispatch_after: Date }>(
      'SELECT dispatch_after FROM monitor_runs WHERE monitor_id = $1', [id],
    );
    await dispatchChecks(pool, queue, options, new Date(+slot.dispatch_after + 1));
    expect(additions).toEqual([runId]);
    const { rows: [current] } = await pool.query(
      'SELECT state, dispatch_attempt FROM monitor_runs WHERE monitor_id = $1', [id],
    );
    expect(current).toEqual({ state: race === 'claim' ? 'RUNNING' : 'PENDING', dispatch_attempt: 1 });
    expect(Boolean(await claimRun(pool, runId, 1, options.leaseMs))).toBe(false);
    expect(await applyCheck(pool, runId, randomUUID(), 'INTERRUPTED')).toBe(false);
  }, timeout);

  it('checks retries beyond protected slots without consuming publication capacity', async () => {
    const { rows: [time] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    const ids = await seedDue('PRIORITY', time.now, Array.from({ length: 51 }, () => ['LOW', 0]));
    const runs = ids.map(() => randomUUID());
    await pool.query(`INSERT INTO monitor_runs (monitor_id,run_id,revision,kind,scheduled_at,dispatch_attempt,dispatch_after)
      SELECT id,run_id,1,'SCHEDULED',$3,1,$3::timestamptz + ord * interval '1 millisecond'
      FROM unnest($1::uuid[], $2::uuid[]) WITH ORDINALITY AS picked(id,run_id,ord)`, [ids, runs, time.now]);
    const inspected: string[] = [];
    const dispatched: string[] = [];
    const queue = {
      isPaused: async () => false, getJobCounts: async () => ({ waiting: 1 }),
      async getJobState(jobId: string): Promise<'waiting' | 'unknown'> {
        inspected.push(jobId);
        return jobId === `${runs[50]}-1` ? 'unknown' : 'waiting';
      },
      addBulk: async (jobs: { data: { runId: string } }[]) => {
        dispatched.push(...jobs.map(job => job.data.runId));
        return [];
      },
    };
    const options = { monitorIds: ids, rate: 1, priorityAgingMs: 5000, leaseMs: 10_000 };
    const tick = new Date(+time.now + 100);
    await dispatchChecks(pool, queue, options, tick);
    expect(inspected).toHaveLength(50);
    expect(dispatched).toEqual([]);
    await dispatchChecks(pool, queue, options, tick);
    expect(inspected).toHaveLength(51);
    expect(dispatched).toEqual([runs[50]]);
    const { rows } = await pool.query(`SELECT dispatch_attempt, count(*)::int AS count FROM monitor_runs
      WHERE monitor_id = ANY($1::uuid[]) GROUP BY dispatch_attempt ORDER BY dispatch_attempt`, [ids]);
    expect(rows).toEqual([{ dispatch_attempt: 1, count: 50 }, { dispatch_attempt: 2, count: 1 }]);
  }, timeout);

  it('serializes manual reservations and preserves a cancelled receipt with an account-wide limit', async () => {
    const id = await monitor();
    const sibling = await monitor();
    const foreign = await monitor(other);
    const checks = `${base}/${id}/checks`;
    await api.get(checks).expect(401);
    await post(id, other).expect(404);
    await post(id).send({}).expect(400);
    const [accepted, busy] = (await Promise.all([post(id), post(id)])).sort((a, b) => a.status - b.status);
    expect(accepted.status).toBe(202);
    expect(accepted.headers['retry-after']).toBe('1');
    expect(accepted.headers['cache-control']).toBe('no-store');
    const receipt = accepted.body.data;
    expect(receipt).toEqual({
      runId: expect.any(String), monitorId: id, kind: 'MANUAL', state: 'PENDING', scheduledAt: expect.any(String),
    });
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('MONITOR_BUSY');

    const location = `${checks}/${receipt.runId}`;
    expect(accepted.headers.location).toBe(location);
    expect((await read(location).expect(202).expect('Retry-After', '1')).body.data).toEqual(receipt);
    await read(location, other).expect(404);
    await read(`${base}/${sibling}/checks/${receipt.runId}`).expect(404);
    await read(checks, other).expect(404);
    const limited = await post(sibling).expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    await post(foreign, other).expect(202);

    await api.patch(`${base}/${id}/status`).set('Cookie', cookie(owner)).set('Origin', auth.appOrigin)
      .send({ status: 'PAUSED' }).expect(200);
    const cancelled = await read(location).expect(200);
    expect(cancelled.body.data).toEqual({
      runId: receipt.runId, monitorId: id, kind: 'MANUAL', scheduledAt: receipt.scheduledAt,
      startedAt: null, finishedAt: expect.any(String), durationMs: null, outcome: 'GAP', httpStatus: null,
      errorKind: 'INTERRUPTED',
    });
    expect((await post(id).expect(409)).body.error.code).toBe('INVALID_TRANSITION');
    await read(location, other).expect(404);
  }, timeout);

  it('filters and paginates owned history using the same range on every outcome', async () => {
    const id = await monitor();
    const runIds = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
    await pool.query(
      `INSERT INTO check_results (run_id, monitor_id, revision, kind, scheduled_at, finished_at, outcome, error_kind)
       VALUES ($1, $4, 1, 'MANUAL', now() - interval '5 minutes', now() - interval '4 minutes', 'GAP', 'INTERRUPTED'),
              ($2, $4, 1, 'SCHEDULED', now() - interval '5 minutes', now() - interval '4 minutes', 'GAP', 'MISSED'),
              ($3, $4, 1, 'SCHEDULED', now() - interval '2 hours', now() - interval '2 hours', 'GAP', 'WORKER_LOST')`,
      [...runIds, id],
    );
    const checks = `${base}/${id}/checks`;
    const ids = (body: { data: { runId: string }[] }) => body.data.map(({ runId }) => runId);
    expect(ids((await read(checks).expect(200)).body)).toEqual(runIds);
    const first = await read(`${checks}?range=1h&outcome=GAP&limit=1`).expect(200);
    expect(ids(first.body)).toEqual([runIds[0]]);
    expect(first.body.meta).toEqual({ page: 1, limit: 1, hasNext: true });
    const second = await read(`${checks}?range=1h&outcome=GAP&limit=1&page=2`).expect(200);
    expect(ids(second.body)).toEqual([runIds[1]]);
    expect(second.body.meta).toEqual({ page: 2, limit: 1, hasNext: false });
    expect(ids((await read(`${checks}?kind=SCHEDULED&range=1h`).expect(200)).body)).toEqual([runIds[1]]);
    expect(ids((await read(`${checks}?kind=MANUAL&outcome=FAILED`).expect(200)).body)).toEqual([]);
    for (const query of ['range=3h', 'kind=manual', 'outcome=DOWN', 'page=0', 'limit=101', 'extra=true']) {
      await read(`${checks}?${query}`).expect(400);
    }
    await read(`${checks}/invalid`).expect(400);
    await read(`${checks}/${randomUUID()}`).expect(404);
    const gap = await read(`${base}/${id}`).expect(200);
    expect(gap.body.data.isStale).toBe(true);
  }, timeout);

  it('rolls back an invalid result and commits a single scheduled observation under concurrent application', async () => {
    const id = await monitor();
    const runId = await scheduledSlot(id);
    expect(await claimRun(pool, runId, 2, 10_000)).toBeUndefined();
    const claims = await Promise.all([claimRun(pool, runId, 1, 10_000), claimRun(pool, runId, 1, 10_000)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const token = claims.find(Boolean)!.token;
    const startedAt = new Date(Date.now() - 100).toISOString();
    const result = {
      startedAt, finishedAt: new Date().toISOString(), durationMs: 100, outcome: 'FAILED' as const,
      httpStatus: 500, errorKind: 'HTTP_STATUS' as const,
    };
    await expect(applyCheck(pool, runId, token, { ...result, httpStatus: 200 })).rejects.toMatchObject({ code: '23514' });
    const stillRunning = await pool.query('SELECT state, execution_token FROM monitor_runs WHERE run_id = $1', [runId]);
    expect(stillRunning.rows).toEqual([{ state: 'RUNNING', execution_token: token }]);
    expect((await pool.query('SELECT last_check_at FROM monitors WHERE id = $1', [id])).rows[0].last_check_at).toBeNull();

    const outcomes = await Promise.all([applyCheck(pool, runId, token, result), applyCheck(pool, runId, token, result)]);
    expect(outcomes.sort()).toEqual([false, true]);
    const schedule = await read(`${base}/${id}`).expect(200);
    expect(schedule.body.data).toMatchObject({
      lastCheckAt: result.finishedAt,
      nextCheckAt: new Date(Date.parse(result.finishedAt) + 5_000).toISOString(),
      health: 'SUSPECTED',
    });
    expect(await schedulingState(id)).toMatchObject({ healthy_streak: 0, first_failure_at: new Date(result.finishedAt) });
    const history = await read(`${base}/${id}/checks`).expect(200);
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0]).toMatchObject({ runId, outcome: 'FAILED', httpStatus: 500 });

    const confirmation = await scheduledSlot(id);
    const claimed = await claimRun(pool, confirmation, 1, 10_000);
    const followUp = { ...result, startedAt: new Date(Date.now() - 100).toISOString(), finishedAt: new Date().toISOString() };
    expect(await applyCheck(pool, confirmation, claimed!.token, followUp)).toBe(true);
    expect(await schedulingState(id)).toMatchObject({
      healthy_streak: 0, health: 'DOWN', first_failure_at: new Date(result.finishedAt),
      next_check_at: new Date(Date.parse(followUp.startedAt) + 30_000),
    });
  }, timeout);

  it('commits the tenth healthy result once and isolates stale, replayed, manual and gap results', async () => {
    const id = await monitor();
    await pool.query("UPDATE monitors SET healthy_streak = 9, health = 'HEALTHY' WHERE id = $1", [id]);
    const runId = await scheduledSlot(id);
    const expired = await claimRun(pool, runId, 1, 10_000);
    await pool.query(
      `UPDATE monitor_runs SET started_at = now() - interval '2 seconds', lease_until = now() - interval '1 second'
       WHERE run_id = $1`, [runId],
    );
    expect(await dispatchOrder([id])).toEqual([id]);
    const claim = await claimRun(pool, runId, 2, 10_000);
    const startedAt = new Date(Date.now() - 100).toISOString();
    const result = {
      startedAt, finishedAt: new Date().toISOString(), durationMs: 100,
      outcome: 'HEALTHY' as const, httpStatus: 200, errorKind: null,
    };
    expect(await applyCheck(pool, runId, expired!.token, 'WORKER_LOST')).toBe(false);
    expect(await applyCheck(pool, runId, claim!.token, result)).toBe(true);
    const adapted = await schedulingState(id);
    expect(adapted).toMatchObject({
      healthy_streak: 10, next_check_at: new Date(Date.parse(startedAt) + 60_000), last_check_at: new Date(result.finishedAt),
    });
    expect(await applyCheck(pool, runId, claim!.token, result)).toBe(false);
    expect(await applyCheck(pool, runId, expired!.token, result)).toBe(false);

    const manual = await reserveManual(pool, owner, id, () => {});
    expect(await dispatchOrder([id])).toEqual([id]);
    const manualClaim = await claimRun(pool, manual.run_id, 1, 10_000);
    expect(await applyCheck(pool, manual.run_id, manualClaim!.token, { ...result, outcome: 'DEGRADED' })).toBe(true);
    expect(await schedulingState(id)).toEqual(adapted);

    const gap = await scheduledSlot(id);
    const gapClaim = await claimRun(pool, gap, 1, 10_000);
    expect(await applyCheck(pool, gap, gapClaim!.token, 'MISSED')).toBe(false);
    expect(await schedulingState(id)).toMatchObject({
      healthy_streak: adapted.healthy_streak, last_check_at: adapted.last_check_at, health: adapted.health,
    });
    const { rows } = await pool.query('SELECT outcome FROM check_results WHERE run_id = $1', [runId]);
    expect(rows).toEqual([{ outcome: 'HEALTHY' }]);
  }, timeout);

  it('orders homogeneous workloads deterministically and ages LOW at exact boundaries', async () => {
    const tick = new Date('2026-01-01T00:00:20Z');
    const fixtures: Array<[Priority, number]> = [
      ['LOW', -4_999], ['STANDARD', -2_000], ['LOW', -5_000], ['LOW', -10_000],
      ['CRITICAL', -100], ['STANDARD', -2_000], ['LOW', -9_999], ['CRITICAL', 1],
    ];
    for (const mode of ['FIXED', 'PRIORITY', 'ADAPTIVE'] as const) {
      const ids = await seedDue(mode, tick, fixtures);
      const [below, standard, tied, criticalRank, critical, sameDeadline, oneRank, future] = ids;
      const standardOrder = [standard, sameDeadline].sort();
      const expected = mode === 'FIXED'
        ? [criticalRank, oneRank, tied, below, ...standardOrder, critical]
        : [criticalRank, critical, oneRank, tied, ...standardOrder, below];
      expect(await dispatchOrder(ids, tick)).toEqual(expected);
      expect((await pool.query('SELECT run_id FROM monitor_runs WHERE monitor_id = $1', [future])).rowCount).toBe(0);
    }
  }, timeout);

  it('keeps fixed monitors at tier-neutral rank in a mixed workload', async () => {
    const tick = new Date('2026-01-01T00:00:20Z');
    const [fixedLow, fixedCritical] = await seedDue('FIXED', tick, [['LOW', -2_000], ['CRITICAL', -1_000]]);
    const [standard, critical] = await seedDue('PRIORITY', tick, [['STANDARD', -1_500], ['CRITICAL', -100]]);
    expect(await dispatchOrder([fixedCritical, fixedLow, standard, critical], tick)).toEqual([
      critical, fixedLow, standard, fixedCritical,
    ]);
  }, timeout);

  it('ranks before limiting, then serves aged work despite a new critical arrival', async () => {
    const tick = new Date('2026-01-01T00:00:20Z');
    const low = await seedDue('PRIORITY', tick, Array.from({ length: 52 }, () => ['LOW', -1_000]));
    const [critical] = await seedDue('PRIORITY', tick, [['CRITICAL', 0]]);
    const readyLow = [...low].sort()[0];
    await pool.query(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, dispatch_after)
       VALUES ($1, $2, 1, 'SCHEDULED', $3, $4)`, [readyLow, randomUUID(), new Date(tick.getTime() - 1000), tick],
    );
    expect(await dispatchOrder([...low, critical], tick, 1)).toEqual([critical]);

    const agedTick = new Date(tick.getTime() + 10_000);
    const [newCritical] = await seedDue('PRIORITY', agedTick, [['CRITICAL', 0]]);
    expect(await dispatchOrder([...low, newCritical], agedTick, 1)).toEqual([readyLow]);
  }, timeout);
});
