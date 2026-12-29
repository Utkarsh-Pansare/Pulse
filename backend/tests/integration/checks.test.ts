import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import { applyCheck } from '../../src/modules/checks/apply.js';
import { claimRun } from '../../src/modules/checks/runs.js';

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
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, dispatch_attempt)
       VALUES ($1, $2, 1, 'SCHEDULED', now(), 1)`, [id, runId],
    );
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
      nextCheckAt: new Date(Date.parse(startedAt) + 30_000).toISOString(),
      health: 'SUSPECTED',
    });
    const history = await read(`${base}/${id}/checks`).expect(200);
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0]).toMatchObject({ runId, outcome: 'FAILED', httpStatus: 500 });
  }, timeout);
});
