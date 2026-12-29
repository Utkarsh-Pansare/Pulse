import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import { claimNotification, dispatchNotifications, finalizeNotification } from '../../src/modules/notifications/delivery.js';
import { dispatchJobId, notificationsQueueName, type NotificationsQueue } from '../../src/queues/index.js';
import { processEmailJob } from '../../src/workers/email-worker.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const route = '/api/v1/notifications';
const timeout = 45_000;
const cookie = (id: string) => `pulse_session=${signSession(auth, id, 0)}`;
const transient = { transient: true, category: 'SMTP_TEMPORARY' } as const;

describe('notification delivery and history on pulse_test', () => {
  const owners = [randomUUID(), randomUUID(), randomUUID()];
  const [owner, historyOwner, otherOwner] = owners;
  let pool: Pool;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    pool = await createTestPool();
    api = request(createApp({ auth, getPool: async () => pool }));
    await pool.query(
      `INSERT INTO users (id, name, email, password_hash)
       SELECT id, 'Notification fixture', id::text || '@example.test', 'fixture'
       FROM unnest($1::uuid[]) AS fixture(id)`,
      [owners],
    );
  }, timeout);

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(
        `DELETE FROM notifications WHERE incident_id IN (
           SELECT i.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.user_id = ANY($1::uuid[])
         )`, [owners],
      );
      await pool.query('DELETE FROM incidents WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1::uuid[]))', [owners]);
      await pool.query('DELETE FROM monitors WHERE user_id = ANY($1::uuid[])', [owners]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]);
    } finally {
      await pool.end();
    }
  }, timeout);

  async function fixture(account = owner, pair = false) {
    const monitorId = randomUUID();
    const incidentId = randomUUID();
    const id = randomUUID();
    const resolvedId = randomUUID();
    await pool.query(
      `WITH monitor AS (
         INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms, next_check_at)
         VALUES ($1, $2, 'Notification fixture', 'http://127.0.0.1:4000/healthy', 'STANDARD', 'ADAPTIVE', 500,
           now() + interval '1 hour') RETURNING id
       ), incident AS (
         INSERT INTO incidents (id, monitor_id, first_failure_at, confirmed_at, recovery_started_at, resolved_at, cause)
         SELECT $3, id, now(), now(), now(), now(), 'TIMEOUT' FROM monitor RETURNING id
       )
       INSERT INTO notifications (id, incident_id, event_type)
       SELECT $4::uuid, id, 'OPENED' FROM incident
       UNION ALL SELECT $5::uuid, id, 'RESOLVED' FROM incident WHERE $6::boolean`,
      [monitorId, account, incidentId, id, resolvedId, pair],
    );
    return { monitorId, incidentId, id, resolvedId };
  }

  async function stored(id: string) {
    const { rows: [row] } = await pool.query(
      'SELECT state, attempts, claim_token, lease_until, sent_at, last_error, next_attempt_at, clock_timestamp() AS now FROM notifications WHERE id = $1',
      [id],
    );
    return row;
  }

  function advanceOwnedRetry(id: string) {
    return pool.query("UPDATE notifications SET next_attempt_at = clock_timestamp() WHERE id = $1 AND state = 'PENDING'", [id]);
  }

  it('races two claims and fences off stale and replayed completions', async () => {
    const { id } = await fixture();
    const claims = await Promise.all([claimNotification(pool, id, 1), claimNotification(pool, id, 1)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claim = claims.find(Boolean)!;
    expect(claim).toMatchObject({ id, recipient: `${owner}@example.test`, attempts: 1 });
    expect(await stored(id)).toMatchObject({ state: 'SENDING', attempts: 1, next_attempt_at: null });
    expect(await finalizeNotification(pool, { ...claim, claim_token: randomUUID() })).toBe(false);
    expect(await finalizeNotification(pool, claim)).toBe(true);
    expect(await finalizeNotification(pool, claim)).toBe(false);
    expect(await claimNotification(pool, id, 2)).toBeUndefined();
    expect(await stored(id)).toMatchObject({
      state: 'SENT', attempts: 1, claim_token: null, lease_until: null, sent_at: expect.any(Date), last_error: null,
    });
  }, timeout);

  it('uses the database clock for both retry delays and exhausts the third claim', async () => {
    const { id } = await fixture();
    for (const [attempt, delayMs] of [[1, 5000], [2, 10_000], [3, null]] as const) {
      const claim = await claimNotification(pool, id, attempt);
      expect(claim).toBeDefined();
      const before = await stored(id);
      expect(await finalizeNotification(pool, claim!, transient)).toBe(true);
      const after = await stored(id);
      expect(after).toMatchObject({
        state: delayMs === null ? 'FAILED' : 'PENDING', attempts: attempt, claim_token: null, lease_until: null,
        last_error: 'SMTP_TEMPORARY', sent_at: null,
      });
      if (delayMs === null) {
        expect(after.next_attempt_at).toBeNull();
      } else {
        expect(after.next_attempt_at.getTime()).toBeGreaterThanOrEqual(before.now.getTime() + delayMs);
        expect(after.next_attempt_at.getTime()).toBeLessThanOrEqual(after.now.getTime() + delayMs);
        expect(await claimNotification(pool, id, attempt)).toBeUndefined();
        await advanceOwnedRetry(id);
      }
    }
    expect(await claimNotification(pool, id, 4)).toBeUndefined();
  }, timeout);

  it('makes a permanent provider rejection terminal and persists only its category', async () => {
    const { id, incidentId } = await fixture();
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('Sensitive provider response'), { responseCode: 550 }));
    const job = { id: dispatchJobId(id, 1), data: { notificationId: id } };
    await processEmailJob(pool, job, send);
    await processEmailJob(pool, job, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await stored(id)).toMatchObject({ state: 'FAILED', attempts: 1, last_error: 'SMTP_PERMANENT', next_attempt_at: null });
    expect((await pool.query('SELECT resolved_at FROM incidents WHERE id = $1', [incidentId])).rows[0].resolved_at).toBeInstanceOf(Date);
  }, timeout);

  it('recovers an expired lease for the next attempt and fails an exhausted lease', async () => {
    const { id, monitorId } = await fixture();
    const addBulk = vi.fn().mockResolvedValue([]);
    const queue = { addBulk } as unknown as NotificationsQueue;
    const expire = () => pool.query(
      "UPDATE notifications SET lease_until = clock_timestamp() - interval '12 seconds' WHERE id = $1", [id],
    );
    const stale = await claimNotification(pool, id, 1);
    expect(stale).toBeDefined();
    await expire();
    expect(await finalizeNotification(pool, stale!)).toBe(false);
    await dispatchNotifications(pool, queue, [monitorId]);
    expect(addBulk).toHaveBeenCalledWith([
      { name: notificationsQueueName, data: { notificationId: id }, opts: { jobId: dispatchJobId(id, 2) } },
    ]);
    expect(await stored(id)).toMatchObject({ state: 'PENDING', attempts: 1, last_error: 'LEASE_EXPIRED' });
    const recovered = await claimNotification(pool, id, 2);
    expect(recovered?.claim_token).not.toBe(stale?.claim_token);
    expect(await finalizeNotification(pool, stale!)).toBe(false);
    expect(await finalizeNotification(pool, recovered!, transient)).toBe(true);
    await advanceOwnedRetry(id);
    expect(await claimNotification(pool, id, 3)).toBeDefined();
    await expire();
    addBulk.mockClear();
    await dispatchNotifications(pool, queue, [monitorId]);
    expect(addBulk).not.toHaveBeenCalled();
    expect(await stored(id)).toMatchObject({
      state: 'FAILED', attempts: 3, last_error: 'LEASE_EXPIRED', next_attempt_at: null, claim_token: null, lease_until: null,
    });
  }, timeout);

  it('filters and pages notification history after owner scoping and omits delivery internals', async () => {
    const ours = await fixture(historyOwner, true);
    const foreign = await fixture(otherOwner);
    const read = (query = '', account = historyOwner) => api.get(route + query).set('Cookie', cookie(account));
    await api.get(route).expect(401);
    const first = await read('?limit=1').expect(200).expect('Cache-Control', 'no-store');
    const second = await read('?limit=1&page=2').expect(200);
    expect(first.body.meta).toEqual({ page: 1, limit: 1, hasNext: true });
    expect(second.body.meta).toEqual({ page: 2, limit: 1, hasNext: false });
    expect([...first.body.data, ...second.body.data].map(({ id }: { id: string }) => id))
      .toEqual([ours.id, ours.resolvedId].sort().reverse());
    const claim = await claimNotification(pool, ours.resolvedId, 1);
    expect(await finalizeNotification(pool, claim!)).toBe(true);
    const { body } = await read(`?incidentId=${ours.incidentId}&state=SENT`).expect(200);
    expect(body).toEqual({
      data: [{
        id: ours.resolvedId, incidentId: ours.incidentId, eventType: 'RESOLVED', state: 'SENT',
        attempts: 1, createdAt: expect.any(String), nextAttemptAt: null, sentAt: expect.any(String),
      }],
      meta: { page: 1, limit: 20, hasNext: false },
    });
    expect((await read(`?incidentId=${foreign.incidentId}`).expect(200)).body.data).toEqual([]);
    expect((await read('', otherOwner).expect(200)).body.data.map(({ id }: { id: string }) => id)).toEqual([foreign.id]);
    for (const query of ['?incidentId=no', '?state=RESOLVED', '?limit=101', '?page=1&page=2', '?extra=1']) {
      await read(query).expect(400);
    }
  }, timeout);
});
