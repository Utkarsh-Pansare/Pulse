import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import { applyCheck } from '../../src/modules/checks/apply.js';
import type { ProbeResult } from '../../src/modules/checks/probe.js';
import { claimRun, reserveManual, type GapReason } from '../../src/modules/checks/runs.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const incidentsPath = '/api/v1/incidents';
const monitorsPath = '/api/v1/monitors';
const timeout = 45_000;
const cookie = (id: string) => `pulse_session=${signSession(auth, id, 0)}`;
const timeline = ['OPENED', 'RECOVERING', 'RECOVERY_FAILED', 'RECOVERING', 'RESOLVED'];

function observation(outcome: ProbeResult['outcome'], errorKind: ProbeResult['errorKind'] = 'HTTP_STATUS'): ProbeResult {
  const start = Date.now() - 1000;
  return {
    startedAt: new Date(start).toISOString(), finishedAt: new Date(start + 100).toISOString(), durationMs: 100,
    outcome, httpStatus: outcome === 'FAILED' ? errorKind === 'HTTP_STATUS' ? 503 : null : 200,
    errorKind: outcome === 'FAILED' ? errorKind : null,
  };
}

describe('incident lifecycle on pulse_test', () => {
  let pool: Pool;
  let api: ReturnType<typeof request>;
  const owners = [randomUUID(), randomUUID()];
  const [owner, other] = owners;

  beforeAll(async () => {
    pool = await createTestPool();
    api = request(createApp({ getPool: async () => pool, auth }));
    await pool.query(
      `INSERT INTO users (id, name, email, password_hash)
       SELECT id, 'Incident fixture', id::text || '@example.test', 'fixture' FROM unnest($1::uuid[]) AS fixture(id)`,
      [owners],
    );
  }, timeout);

  afterAll(async () => {
    if (!pool) return;
    try {
      for (const table of ['notifications', 'incident_events']) {
        await pool.query(
          `DELETE FROM ${table} WHERE incident_id IN (
             SELECT i.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.user_id = ANY($1)
           )`, [owners],
        );
      }
      for (const table of ['incidents', 'check_results', 'monitor_runs']) {
        await pool.query(`DELETE FROM ${table} WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1))`, [owners]);
      }
      await pool.query('DELETE FROM monitors WHERE user_id = ANY($1)', [owners]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [owners]);
    } finally {
      await pool.end();
    }
  }, timeout);

  async function monitor(enabled = true, account = owner) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms,
                             next_check_at, notifications_enabled)
       VALUES ($1, $2, 'Incident fixture', 'http://127.0.0.1:4000/healthy', 'STANDARD', 'ADAPTIVE', 50,
         clock_timestamp() + interval '1 hour', $3)`,
      [id, account, enabled],
    );
    return id;
  }

  async function scheduled(id: string) {
    const runId = randomUUID();
    await pool.query(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, dispatch_attempt)
       SELECT id, $2, revision, 'SCHEDULED', clock_timestamp(), 1 FROM monitors WHERE id = $1`,
      [id, runId],
    );
    const claim = await claimRun(pool, runId, 1, 25_000);
    expect(claim).toBeDefined();
    return { runId, token: claim!.token };
  }

  async function observe(id: string, result: ProbeResult | GapReason) {
    const { runId, token } = await scheduled(id);
    expect(await applyCheck(pool, runId, token, result)).toBe(typeof result !== 'string');
    return runId;
  }

  async function open(id: string) {
    await observe(id, observation('FAILED'));
    await observe(id, observation('FAILED', 'TIMEOUT'));
    const rows = await incidentRows(id);
    expect(rows).toHaveLength(1);
    return rows[0].id as string;
  }

  async function state(id: string) {
    const { rows: [row] } = await pool.query('SELECT * FROM monitors WHERE id = $1', [id]);
    return row;
  }

  async function incidentRows(id: string) {
    const { rows } = await pool.query('SELECT * FROM incidents WHERE monitor_id = $1 ORDER BY confirmed_at, id', [id]);
    return rows;
  }

  async function notifications(id: string) {
    const { rows } = await pool.query(
      'SELECT * FROM notifications WHERE incident_id = $1 ORDER BY created_at, id', [id],
    );
    return rows;
  }

  function read(path = incidentsPath, account = owner) {
    return api.get(path).set('Cookie', cookie(account));
  }

  function status(id: string, value: string) {
    return api.patch(`${monitorsPath}/${id}/status`).set('Cookie', cookie(owner)).set('Origin', auth.appOrigin)
      .send({ status: value });
  }

  it('clears suspicion on success and isolates a manual timeout and a scheduled gap', async () => {
    const id = await monitor();
    const first = observation('FAILED');
    await observe(id, first);
    const before = await state(id);
    expect(before).toMatchObject({ health: 'SUSPECTED', first_failure_at: new Date(first.finishedAt), healthy_streak: 0 });

    const manual = await reserveManual(pool, owner, id, () => {});
    await pool.query('UPDATE monitor_runs SET dispatch_attempt = 1 WHERE run_id = $1', [manual.run_id]);
    const claim = await claimRun(pool, manual.run_id, 1, 25_000);
    expect(await applyCheck(pool, manual.run_id, claim!.token, observation('FAILED', 'TIMEOUT'))).toBe(true);
    expect(await state(id)).toEqual(before);
    const gapId = await observe(id, 'WORKER_LOST');
    expect((await pool.query('SELECT outcome FROM check_results WHERE run_id = $1', [gapId])).rows).toEqual([{ outcome: 'GAP' }]);
    expect(await state(id)).toMatchObject({
      health: 'SUSPECTED', first_failure_at: before.first_failure_at, last_check_at: before.last_check_at, healthy_streak: 0,
    });
    expect(await incidentRows(id)).toEqual([]);
    await observe(id, observation('HEALTHY'));
    expect(await incidentRows(id)).toEqual([]);
    expect(await state(id)).toMatchObject({ health: 'HEALTHY', first_failure_at: null, healthy_streak: 1 });
    await observe(id, observation('FAILED'));
    expect((await state(id)).health).toBe('SUSPECTED');
    await status(id, 'PAUSED').expect(200);
    expect((await status(id, 'ACTIVE').expect(200)).body.data.health).toBe('UNKNOWN');
    expect(await state(id)).toMatchObject({ first_failure_at: null, healthy_streak: 0 });
  }, timeout);

  it.each([true, false])('records one outage, failed recovery and resolution with notifications enabled=%s', async (enabled) => {
    const id = await monitor(enabled);
    const first = observation('FAILED');
    await observe(id, first);
    const gap = await observe(id, 'MISSED');
    const { runId, token } = await scheduled(id);
    const confirming = observation('FAILED', 'TIMEOUT');
    const replay = await Promise.all([applyCheck(pool, runId, token, confirming), applyCheck(pool, runId, token, confirming)]);
    expect(replay.sort()).toEqual([false, true]);
    const [incident] = await incidentRows(id);
    expect(incident).toMatchObject({
      first_failure_at: new Date(first.finishedAt), cause: 'TIMEOUT', recovery_started_at: null, resolved_at: null,
    });
    expect(incident.confirmed_at.getTime()).toBeGreaterThan(Date.parse(confirming.finishedAt));
    expect(await state(id)).toMatchObject({ health: 'DOWN', healthy_streak: 0, first_failure_at: incident.first_failure_at });
    const repeated = await observe(id, observation('FAILED'));
    const firstRecovery = await observe(id, observation('DEGRADED'));
    expect((await state(id)).health).toBe('RECOVERING');
    const failedRecovery = await observe(id, observation('FAILED'));
    expect(await incidentRows(id)).toEqual([incident]);
    expect(await state(id)).toMatchObject({ health: 'DOWN', first_failure_at: incident.first_failure_at });
    const secondRecovery = await observe(id, observation('HEALTHY'));
    const recoveryStart = (await incidentRows(id))[0].recovery_started_at;
    const resolved = await observe(id, observation('DEGRADED'));
    expect(await state(id)).toMatchObject({ health: 'DEGRADED', first_failure_at: null, healthy_streak: 0 });
    const [closed] = await incidentRows(id);
    expect(await incidentRows(id)).toEqual([{
      ...incident, recovery_started_at: recoveryStart, resolved_at: expect.any(Date),
    }]);
    const { body: { data } } = await read(`${incidentsPath}/${incident.id}`).expect(200);
    expect(data).toMatchObject({
      id: incident.id, monitorId: id, state: 'RESOLVED', cause: 'TIMEOUT',
      firstFailureAt: first.finishedAt, confirmedAt: incident.confirmed_at.toISOString(),
      recoveryStartedAt: recoveryStart.toISOString(), resolvedAt: closed.resolved_at.toISOString(),
    });
    expect(data.events.map((event: { eventType: string }) => event.eventType)).toEqual(timeline);
    expect(data.events.map((event: { runId: string }) => event.runId)).toEqual([
      runId, firstRecovery, failedRecovery, secondRecovery, resolved,
    ]);
    expect(data.events.map((event: { runId: string }) => event.runId)).not.toContain(gap);
    expect(data.events.map((event: { runId: string }) => event.runId)).not.toContain(repeated);
    expect(data.events[0].occurredAt).toBe(data.confirmedAt);
    expect(data.events[3].occurredAt).toBe(data.recoveryStartedAt);
    expect(data.events[4].occurredAt).toBe(data.resolvedAt);
    expect(await notifications(incident.id)).toEqual(enabled ? [
      expect.objectContaining({ event_type: 'OPENED', state: 'PENDING', attempts: 0, next_attempt_at: incident.confirmed_at }),
      expect.objectContaining({ event_type: 'RESOLVED', state: 'PENDING', attempts: 0, next_attempt_at: closed.resolved_at }),
    ] : []);
    expect((await pool.query('SELECT run_id FROM check_results WHERE monitor_id = $1', [id])).rows).toHaveLength(8);
  }, timeout);

  it('keeps unresolved incidents through pause and resume and scopes history to the owner', async () => {
    const id = await monitor();
    const incidentId = await open(id);
    const foreignMonitor = await monitor(true, other);
    const foreign = await open(foreignMonitor);
    await api.get(incidentsPath).expect(401).expect('Cache-Control', 'no-store');
    await api.get(`${incidentsPath}/${incidentId}`).expect(401);
    await read(`${incidentsPath}/${foreign}`).expect(404);
    await read(`${incidentsPath}/${incidentId}`, other).expect(404);
    await read(`${incidentsPath}/${randomUUID()}`).expect(404);
    await read(`${incidentsPath}/invalid`).expect(400);
    await read(`${incidentsPath}/${incidentId}?page=1`).expect(400);
    for (const query of ['page=0', 'limit=101', 'state=RECOVERING', 'monitorId=invalid', 'extra=true', 'page=1&page=2']) {
      await read(`${incidentsPath}?${query}`).expect(400);
    }
    expect((await read(`${incidentsPath}?monitorId=${foreignMonitor}`).expect(200)).body.data).toEqual([]);
    expect((await read(incidentsPath, other).expect(200)).body.data.map((row: { id: string }) => row.id)).toEqual([foreign]);
    expect((await status(id, 'ARCHIVED').expect(409)).body.error.code).toBe('OPEN_INCIDENT');
    await observe(id, observation('HEALTHY'));
    await status(id, 'PAUSED').expect(200);
    expect((await status(id, 'ARCHIVED').expect(409)).body.error.code).toBe('OPEN_INCIDENT');
    const paused = await read(`${incidentsPath}?monitorId=${id}&state=OPEN`).expect(200).expect('Cache-Control', 'no-store');
    expect(paused.body.data).toEqual([expect.objectContaining({
      id: incidentId, state: 'OPEN', recoveryStartedAt: expect.any(String), resolvedAt: null,
    })]);
    await api.patch(`${monitorsPath}/${id}`).set('Cookie', cookie(owner)).set('Origin', auth.appOrigin)
      .send({ notificationsEnabled: false }).expect(200);
    expect((await status(id, 'ACTIVE').expect(200)).body.data.health).toBe('DOWN');
    const restarted = (await read(`${incidentsPath}/${incidentId}`).expect(200)).body.data;
    expect(restarted.recoveryStartedAt).toBeNull();
    expect(restarted.events.map((event: { eventType: string }) => event.eventType)).toEqual(['OPENED', 'RECOVERING']);
    await observe(id, observation('DEGRADED'));
    expect((await state(id)).health).toBe('RECOVERING');
    await observe(id, observation('HEALTHY'));
    expect(await state(id)).toMatchObject({ health: 'HEALTHY', healthy_streak: 0 });
    expect(await notifications(incidentId)).toEqual([expect.objectContaining({ event_type: 'OPENED' })]);
    await observe(id, observation('FAILED'));
    await observe(id, observation('FAILED'));
    const [, later] = await incidentRows(id);
    const query = `${incidentsPath}?monitorId=${id}&limit=1`;
    expect((await read(query).expect(200)).body).toEqual({
      data: [expect.objectContaining({ id: later.id, state: 'OPEN' })], meta: { page: 1, limit: 1, hasNext: true },
    });
    expect((await read(`${query}&page=2`).expect(200)).body).toEqual({
      data: [expect.objectContaining({ id: incidentId, state: 'RESOLVED' })], meta: { page: 2, limit: 1, hasNext: false },
    });
    expect((await read(`${query}&state=RESOLVED`).expect(200)).body.data[0].id).toBe(incidentId);
    await observe(id, observation('HEALTHY'));
    await observe(id, observation('HEALTHY'));
    await status(id, 'ARCHIVED').expect(200);
    expect((await read(`${incidentsPath}?monitorId=${id}&state=RESOLVED`).expect(200)).body.data).toHaveLength(2);
    expect((await read(`${incidentsPath}/${incidentId}`).expect(200)).body.data.events).toHaveLength(4);
  }, timeout);

  it('rolls back after incident writes and retries the same completion once', async () => {
    const id = await monitor();
    await observe(id, observation('FAILED'));
    const { runId, token } = await scheduled(id);
    const result = observation('FAILED', 'TIMEOUT');
    const before = await state(id);
    const client = await pool.connect();
    const originalQuery = client.query;
    const forcedError = new Error('Test failure after scheduled writes');
    const connect = vi.spyOn(pool, 'connect').mockImplementationOnce(() => Promise.resolve(client));
    const query = vi.spyOn(client, 'query').mockImplementation((...args) => {
      if (args[0] === 'DELETE FROM monitor_runs WHERE run_id = $1') throw forcedError;
      return Reflect.apply(originalQuery, client, args);
    });
    try {
      await expect(applyCheck(pool, runId, token, result)).rejects.toBe(forcedError);
      for (const write of ['INSERT INTO check_results', 'INSERT INTO incidents', 'INSERT INTO incident_events',
        'INSERT INTO notifications', 'UPDATE monitors SET last_check_at']) {
        expect(query.mock.calls.some(([sql]) => String(sql).startsWith(write))).toBe(true);
      }
    } finally {
      connect.mockRestore();
      query.mockRestore();
    }
    expect(await state(id)).toEqual(before);
    expect(await incidentRows(id)).toEqual([]);
    for (const table of ['check_results', 'incident_events']) {
      expect((await pool.query(`SELECT run_id FROM ${table} WHERE run_id = $1`, [runId])).rows).toEqual([]);
    }
    expect((await pool.query('SELECT state, execution_token FROM monitor_runs WHERE run_id = $1', [runId])).rows)
      .toEqual([{ state: 'RUNNING', execution_token: token }]);
    expect(await applyCheck(pool, runId, token, result)).toBe(true);
    expect(await applyCheck(pool, runId, token, result)).toBe(false);
    const rows = await incidentRows(id);
    expect(rows).toHaveLength(1);
    expect(await notifications(rows[0].id)).toEqual([expect.objectContaining({ event_type: 'OPENED', state: 'PENDING' })]);
    expect((await pool.query('SELECT event_type FROM incident_events WHERE run_id = $1', [runId])).rows)
      .toEqual([{ event_type: 'OPENED' }]);
    expect((await pool.query('SELECT run_id FROM monitor_runs WHERE run_id = $1', [runId])).rows).toEqual([]);
  }, timeout);

  it('enforces incident, event, and notification constraints in PostgreSQL', async () => {
    const id = await monitor();
    const incidentId = await open(id);
    await expect(pool.query(
      `INSERT INTO incidents (id, monitor_id, first_failure_at, confirmed_at, cause)
       VALUES ($1, $2, now(), now(), 'DNS')`, [randomUUID(), id],
    )).rejects.toMatchObject({ code: '23505', constraint: 'incidents_open_monitor_idx' });
    await expect(pool.query('UPDATE incidents SET resolved_at = now() WHERE id = $1', [incidentId]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query("UPDATE incidents SET recovery_started_at = confirmed_at - interval '1 second' WHERE id = $1", [incidentId]))
      .rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(
      `INSERT INTO incident_events (id, incident_id, run_id, event_type, occurred_at)
       SELECT $1, incident_id, run_id, 'RECOVERING', now() FROM incident_events WHERE incident_id = $2`,
      [randomUUID(), incidentId],
    )).rejects.toMatchObject({ code: '23505', constraint: 'incident_events_run_id_key' });
    await expect(pool.query(
      "INSERT INTO notifications (id, incident_id, event_type) VALUES ($1, $2, 'OPENED')", [randomUUID(), incidentId],
    )).rejects.toMatchObject({ code: '23505', constraint: 'notifications_incident_id_event_type_key' });
    for (const change of [
      'next_attempt_at = NULL', "state = 'SENDING', next_attempt_at = NULL, lease_until = now()", 'sent_at = now()',
    ]) {
      await expect(pool.query(`UPDATE notifications SET ${change} WHERE incident_id = $1`, [incidentId]))
        .rejects.toMatchObject({ code: '23514' });
    }
  }, timeout);
});
