import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment, validateMonitorEnvironment } from '../../src/config/env.js';
import { createTestPool, withTransaction } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const base = '/api/v1/monitors';
const input = { name: '  API health  ', url: 'HTTPS://API.EXAMPLE.TEST:443/health?check=1', priority: 'STANDARD', latencyThresholdMs: 1 };
const dbTimeout = 30_000;
const cookie = (owner: string) => `pulse_session=${signSession(auth, owner, 0)}`;

describe('monitor management on pulse_test', () => {
  let pool: Pool;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    pool = await createTestPool();
    api = makeApi();
  }, dbTimeout);

  afterAll(async () => {
    await pool?.end();
  });

  function makeApi(limit = '100') {
    const monitors = validateMonitorEnvironment({
      NODE_ENV: 'test', MONITOR_LIMIT: limit,
      ALLOWED_MONITOR_ORIGINS: 'https://api.example.test', SIMULATOR_ORIGIN: 'http://localhost:4000',
    });
    return request(createApp({ auth, monitors, getPool: async () => pool }));
  }

  async function withOwners(count: number, run: (owners: string[]) => Promise<void>) {
    const owners = Array.from({ length: count }, () => randomUUID());
    try {
      for (const owner of owners) {
        await pool.query('INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)',
          [owner, 'Phase 03 Fixture', `${owner}@example.test`, 'monitor-test-fixture']);
      }
      await run(owners);
    } finally {
      await pool.query('DELETE FROM monitors WHERE user_id = ANY($1::uuid[])', [owners]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]);
    }
  }

  function create(owner: string, overrides: Record<string, unknown> = {}, client = api) {
    return client.post(base).set('Cookie', cookie(owner)).set('Origin', auth.appOrigin).send({ ...input, ...overrides });
  }

  function read(owner: string, path = '') {
    return api.get(`${base}${path}`).set('Cookie', cookie(owner));
  }

  function change(owner: string, path: string, body: Record<string, unknown>, client = api) {
    return client.patch(`${base}/${path}`).set('Cookie', cookie(owner)).set('Origin', auth.appOrigin).send(body);
  }

  async function revision(owner: string, id: string) {
    const { rows } = await pool.query<{ revision: number }>('SELECT revision FROM monitors WHERE user_id = $1 AND id = $2', [owner, id]);
    return rows[0].revision;
  }

  it('stores the approved URL and defaults, accepts the simulator and enforces target policy', async () => {
    await withOwners(1, async ([owner]) => {
      const before = Date.now();
      const created = await create(owner).expect(201).expect('Cache-Control', 'no-store');
      const data = created.body.data;
      expect(created.body).toEqual({ data: {
        id: expect.stringMatching(/^[a-f0-9-]{36}$/), name: 'API health', url: 'https://api.example.test/health?check=1',
        priority: 'STANDARD', schedulingMode: 'ADAPTIVE', latencyThresholdMs: 1, notificationsEnabled: true,
        status: 'ACTIVE', health: 'UNKNOWN', isStale: false, lastCheckAt: null,
        nextCheckAt: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String),
      } });
      expect(Date.parse(data.nextCheckAt)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(data.nextCheckAt)).toBeLessThanOrEqual(Date.now() + 30_000);
      expect(await revision(owner, data.id)).toBe(1);

      const simulator = await create(owner, { url: 'http://localhost:4000/check', schedulingMode: 'FIXED', notificationsEnabled: false, latencyThresholdMs: 1999 }).expect(201);
      expect(simulator.body.data).toMatchObject({ url: 'http://localhost:4000/check', schedulingMode: 'FIXED', notificationsEnabled: false, latencyThresholdMs: 1999 });
      const blocked = await create(owner, { url: 'http://localhost:4001/check' }).expect(403);
      expect(blocked.body.error.code).toBe('TARGET_NOT_ALLOWED');
      await create(owner, { url: '/check' }).expect(400);
    });
  }, dbTimeout);

  it('scopes list, read, edit and status to the authenticated owner', async () => {
    await withOwners(2, async ([owner, other]) => {
      const first = (await create(owner).expect(201)).body.data;
      const second = (await create(other).expect(201)).body.data;
      expect((await read(owner).expect(200)).body.data.map((row: { id: string }) => row.id)).toEqual([first.id]);
      expect((await read(other).expect(200)).body.data.map((row: { id: string }) => row.id)).toEqual([second.id]);
      const missing = await read(other, `/${randomUUID()}`).expect(404);
      const foreign = await read(other, `/${first.id}`).expect(404);
      expect(foreign.body).toEqual(missing.body);
      await change(other, first.id, { name: 'Foreign edit' }).expect(404);
      await change(other, `${first.id}/status`, { status: 'PAUSED' }).expect(404);
      expect((await read(owner, `/${first.id}`).expect(200)).body.data).toMatchObject({ name: first.name, status: 'ACTIVE' });
      expect(await revision(owner, first.id)).toBe(1);
    });
  }, dbTimeout);

  it('paginates by update time and ID, filters, and excludes archived monitors by default', async () => {
    await withOwners(1, async ([owner]) => {
      const low = (await create(owner, { priority: 'LOW' }).expect(201)).body.data.id;
      const critical = (await create(owner, { priority: 'CRITICAL' }).expect(201)).body.data.id;
      const archived = (await create(owner).expect(201)).body.data.id;
      await change(owner, `${archived}/status`, { status: 'ARCHIVED' }).expect(200);
      await change(owner, `${low}/status`, { status: 'PAUSED' }).expect(200);
      await pool.query('UPDATE monitors SET health = $3 WHERE user_id = $1 AND id = $2', [owner, critical, 'HEALTHY']);
      await pool.query('UPDATE monitors SET updated_at = $2 WHERE user_id = $1 AND id = ANY($3::uuid[])',
        [owner, new Date('2026-01-01T00:00:00Z'), [low, critical]]);
      const [first, second] = [low, critical].sort().reverse();

      const ids = (body: { data: { id: string }[] }) => body.data.map((row) => row.id);
      const newest = await read(owner).expect(200);
      expect(newest.body.meta).toEqual({ page: 1, limit: 20, hasNext: false });
      expect(ids(newest.body)).toEqual([first, second]);
      const page1 = await read(owner, '?limit=1').expect(200);
      expect(ids(page1.body)).toEqual([first]);
      expect(page1.body.meta).toEqual({ page: 1, limit: 1, hasNext: true });
      const page2 = await read(owner, '?page=2&limit=1').expect(200);
      expect(ids(page2.body)).toEqual([second]);
      expect(page2.body.meta).toEqual({ page: 2, limit: 1, hasNext: false });
      expect(ids((await read(owner, '?status=PAUSED').expect(200)).body)).toEqual([low]);
      expect(ids((await read(owner, '?priority=LOW').expect(200)).body)).toEqual([low]);
      expect(ids((await read(owner, '?health=HEALTHY').expect(200)).body)).toEqual([critical]);
      expect(ids((await read(owner, '?status=ARCHIVED').expect(200)).body)).toEqual([archived]);
      expect((await read(owner, `/${archived}`).expect(200)).body.data.status).toBe('ARCHIVED');
    });
  }, dbTimeout);

  it('updates one revision per change and preserves history across pause, resume and archive', async () => {
    await withOwners(1, async ([owner]) => {
      const original = (await create(owner).expect(201)).body.data;
      const id = original.id;
      const statusPath = `${id}/status`;
      const noopEdit = await change(owner, id, { name: ' API health ' }).expect(200);
      expect(noopEdit.body.data.updatedAt).toBe(original.updatedAt);
      expect(await revision(owner, id)).toBe(1);

      const renamed = await change(owner, id, { name: ' Renamed ', notificationsEnabled: false }).expect(200);
      expect(renamed.body.data).toMatchObject({ name: 'Renamed', notificationsEnabled: false, nextCheckAt: original.nextCheckAt });
      expect(await revision(owner, id)).toBe(2);
      const beforeScheduleEdit = Date.now();
      const rescheduled = await change(owner, id, { priority: 'CRITICAL', schedulingMode: 'PRIORITY' }).expect(200);
      expect(Date.parse(rescheduled.body.data.nextCheckAt)).toBeGreaterThanOrEqual(beforeScheduleEdit);
      expect(Date.parse(rescheduled.body.data.nextCheckAt)).toBeLessThanOrEqual(Date.now() + 5000);
      expect(await revision(owner, id)).toBe(3);

      const observed = new Date('2026-01-01T00:00:00Z');
      await pool.query(`UPDATE monitors SET health = 'SUSPECTED', healthy_streak = 3, first_failure_at = $3,
                        last_check_at = $3, next_check_at = clock_timestamp() - interval '3 seconds'
                        WHERE user_id = $1 AND id = $2`, [owner, id, observed]);
      expect((await read(owner, `/${id}`).expect(200)).body.data.isStale).toBe(true);

      const paused = (await change(owner, statusPath, { status: 'PAUSED' }).expect(200)).body.data;
      expect(paused).toMatchObject({ status: 'PAUSED', health: 'SUSPECTED', nextCheckAt: null, isStale: false });
      const repeated = await change(owner, statusPath, { status: 'PAUSED' }).expect(200);
      expect(repeated.body.data).toEqual(paused);
      expect(await revision(owner, id)).toBe(4);

      const beforeResume = Date.now();
      const resumed = (await change(owner, statusPath, { status: 'ACTIVE' }).expect(200)).body.data;
      expect(resumed).toMatchObject({ status: 'ACTIVE', health: 'UNKNOWN', lastCheckAt: observed.toISOString() });
      expect(Date.parse(resumed.nextCheckAt)).toBeGreaterThanOrEqual(beforeResume);
      expect(Date.parse(resumed.nextCheckAt)).toBeLessThanOrEqual(Date.now() + 5000);
      const { rows: [state] } = await pool.query('SELECT healthy_streak, first_failure_at FROM monitors WHERE user_id = $1 AND id = $2', [owner, id]);
      expect(state).toEqual({ healthy_streak: 0, first_failure_at: null });
      expect(await revision(owner, id)).toBe(5);

      const archived = (await change(owner, statusPath, { status: 'ARCHIVED' }).expect(200)).body.data;
      expect(archived).toMatchObject({ status: 'ARCHIVED', nextCheckAt: null, isStale: false, lastCheckAt: observed.toISOString() });
      expect((await change(owner, statusPath, { status: 'ARCHIVED' }).expect(200)).body.data).toEqual(archived);
      expect((await change(owner, statusPath, { status: 'ACTIVE' }).expect(409)).body.error.code).toBe('INVALID_TRANSITION');
      expect((await change(owner, id, { name: 'Invalid edit' }).expect(409)).body.error.code).toBe('INVALID_TRANSITION');
      expect(await revision(owner, id)).toBe(6);
    });
  }, dbTimeout);

  it('serializes simultaneous creates and releases quota only on archive', async () => {
    await withOwners(1, async ([owner]) => {
      const limited = makeApi('1');
      const [created, rejected] = (await Promise.all([create(owner, {}, limited), create(owner, {}, limited)]))
        .sort((a, b) => a.status - b.status);
      expect(created.status).toBe(201);
      expect(rejected.status).toBe(409);
      expect(rejected.body.error.code).toBe('MONITOR_LIMIT');
      const stored = await pool.query('SELECT id FROM monitors WHERE user_id = $1', [owner]);
      expect(stored.rows).toEqual([{ id: created.body.data.id }]);

      const statusPath = `${created.body.data.id}/status`;
      await change(owner, statusPath, { status: 'PAUSED' }, limited).expect(200);
      expect((await create(owner, {}, limited).expect(409)).body.error.code).toBe('MONITOR_LIMIT');
      await change(owner, statusPath, { status: 'ARCHIVED' }, limited).expect(200);
      await create(owner, {}, limited).expect(201);
      const states = await pool.query('SELECT status FROM monitors WHERE user_id = $1 ORDER BY status', [owner]);
      expect(states.rows).toEqual([{ status: 'ACTIVE' }, { status: 'ARCHIVED' }]);
    });
  }, dbTimeout);

  it('enforces the new table constraints and has both planned indexes', async () => {
    await withOwners(1, async ([owner]) => {
      const id = (await create(owner).expect(201)).body.data.id;
      for (const [column, invalid] of [
        ['latency_threshold_ms', 0], ['latency_threshold_ms', 2000], ['status', 'BROKEN'], ['health', 'BROKEN'],
        ['priority', 'BROKEN'], ['scheduling_mode', 'BROKEN'], ['name', ' untrimmed '], ['revision', 0],
        ['healthy_streak', -1], ['next_check_at', null], ['status', 'PAUSED'], ['first_failure_at', new Date()],
      ]) {
        await expect(withTransaction(pool, async (client) => {
          await client.query(`UPDATE monitors SET ${column} = $3 WHERE user_id = $1 AND id = $2`, [owner, id, invalid]);
          throw new Error('Expected a constraint violation.');
        })).rejects.toMatchObject({ code: '23514' });
      }

      await expect(withTransaction(pool, async (client) => {
        await client.query('UPDATE monitors SET user_id = $3 WHERE user_id = $1 AND id = $2', [owner, id, randomUUID()]);
        throw new Error('Expected a foreign key violation.');
      })).rejects.toMatchObject({ code: '23503' });
    });

    const { rows } = await pool.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'monitors'",
    );
    expect(rows).toEqual(expect.arrayContaining([
      { indexname: 'monitors_owner_listing_idx', indexdef: expect.stringContaining('(user_id, updated_at DESC, id)') },
      { indexname: 'monitors_active_due_idx', indexdef: expect.stringMatching(/\(next_check_at, id\) WHERE \(status = 'ACTIVE'::text\)/) },
    ]));
  }, dbTimeout);
});
