import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment, type AuthConfig } from '../../src/config/env.js';
import { createTestPool, withTransaction } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import type { StreamTiming } from '../../src/modules/events/stream.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const timeout = 45_000;
const timing = { pollMs: 60, heartbeatMs: 180, reconcileMs: 60_000 };
const allMonitors = 'event: refresh\ndata: {"monitorId":null}';
const monitorRefresh = (id: string) => `event: refresh\ndata: {"monitorId":"${id}"}`;

async function until(label: string, ready: () => boolean, deadline = 12_000) {
  const expires = performance.now() + deadline;
  while (!ready()) {
    if (performance.now() >= expires) throw new Error(`Timed out waiting for ${label}.`);
    await delay(30);
  }
}

describe('authenticated live SSE on pulse_test', () => {
  const owners = [randomUUID(), randomUUID(), randomUUID()];
  const monitors = [randomUUID(), randomUUID(), randomUUID()];
  let pool: Pool;
  const closers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    pool = await createTestPool();
    await pool.query(
      `WITH fixture_users AS (
         INSERT INTO users (id, name, email, password_hash)
         SELECT id, 'Event fixture', id::text || '@example.test', 'fixture'
         FROM unnest($1::uuid[]) AS fixture(id) RETURNING id
       )
       INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms, next_check_at)
       SELECT m.id, u.id, 'Event fixture', 'http://127.0.0.1:4000/healthy', 'STANDARD', 'ADAPTIVE', 500,
         now() + interval '1 hour'
       FROM unnest($2::uuid[], $3::uuid[]) AS m(id, owner_id) JOIN fixture_users u ON u.id = m.owner_id`,
      [owners, monitors, [owners[0], owners[0], owners[1]]],
    );
  }, timeout);

  afterEach(async () => {
    await Promise.all(closers.splice(0).map((close) => close()));
  }, timeout);

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query('DELETE FROM monitors WHERE id = ANY($1::uuid[])', [monitors]);
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]);
    } finally {
      await pool.end();
    }
  }, timeout);

  async function listen(config = auth, streamTiming: StreamTiming = timing) {
    const polls: string[][] = [];
    let inFlight = 0;
    let mostConcurrent = 0;
    const instrumentedPool = {
      async query(sql: string, params: unknown[]) {
        if (!sql.includes('u.id AS owner_id')) return pool.query(sql, params);
        inFlight += 1;
        mostConcurrent = Math.max(mostConcurrent, inFlight);
        try {
          await delay(streamTiming.pollMs * 2);
          const result = await pool.query(sql, params);
          polls.push(params[0] as string[]);
          return result;
        } finally {
          inFlight -= 1;
        }
      },
    } as unknown as Pool;
    const app = createApp({ auth: config, getPool: async () => instrumentedPool, streamTiming });
    const server = app.listen(0, '127.0.0.1');
    const controllers = new Set<AbortController>();
    closers.push(async () => {
      for (const controller of controllers) controller.abort();
      app.closeEventStreams();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await until('in-flight polling cleanup', () => inFlight === 0);
    });
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (ownerId: string, version = 0) => `pulse_session=${signSession(config, ownerId, version)}`;

    async function connect(session: string) {
      const controller = new AbortController();
      controllers.add(controller);
      const connectTimer = setTimeout(() => controller.abort(), 12_000);
      let response: Response;
      try {
        response = await fetch(`${origin}/api/v1/events`, {
          headers: { Cookie: session }, signal: controller.signal,
        });
      } finally {
        clearTimeout(connectTimer);
      }
      const log = { frames: [] as string[], ended: false };
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        let buffer = '';
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const frames = buffer.split('\n\n');
            buffer = frames.pop()!;
            log.frames.push(...frames);
          }
        } catch {
          // Aborting a client closes its reader.
        } finally {
          reader.releaseLock();
          log.ended = true;
          controllers.delete(controller);
        }
      })();
      return { response, log, abort: () => controller.abort() };
    }

    return { origin, cookie, connect, polls, mostConcurrent: () => mostConcurrent, inFlight: () => inFlight };
  }

  it('frames committed owner-only changes, coalesces bursts, and shares one poll loop', async () => {
    const api = await listen();
    const unauthorized = await fetch(`${api.origin}/api/v1/events`);
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get('content-type')).toContain('application/json');
    await unauthorized.body?.cancel();
    const bad = await fetch(`${api.origin}/api/v1/events?ownerId=${owners[1]}`, { headers: { Cookie: api.cookie(owners[0]) } });
    expect(bad.status).toBe(400);
    await bad.body?.cancel();

    const [first, second] = await Promise.all([api.connect(api.cookie(owners[0])), api.connect(api.cookie(owners[1]))]);
    for (const client of [first, second]) {
      expect(client.response.status).toBe(200);
      expect(client.response.headers.get('content-type')).toMatch(/^text\/event-stream(?:; charset=utf-8)?$/i);
      expect(client.response.headers.get('cache-control')).toBe('no-store, no-transform');
      expect(client.response.headers.get('x-accel-buffering')).toBe('no');
      await until('initial refresh frame', () => client.log.frames.length > 0);
      expect(client.log.frames[0]).toBe(allMonitors);
    }
    await until('shared poll for both owners', () => api.polls.some((ids) => ids.length === 2));
    await withTransaction(pool, async (client) => {
      await client.query('UPDATE monitors SET updated_at = clock_timestamp() WHERE id = $1', [monitors[0]]);
      const before = api.polls.length;
      await until('poll during uncommitted update', () => api.polls.length > before);
      expect(first.log.frames).not.toContain(monitorRefresh(monitors[0]));
    });
    await until('committed monitor refresh', () => first.log.frames.includes(monitorRefresh(monitors[0])));
    expect(second.log.frames).not.toContain(monitorRefresh(monitors[0]));
    await pool.query('UPDATE monitors SET updated_at = clock_timestamp() WHERE id = ANY($1::uuid[])', [monitors.slice(0, 2)]);
    await until('coalesced refresh', () => first.log.frames.filter((frame) => frame === allMonitors).length === 2);
    expect(second.log.frames.filter((frame) => frame !== ': heartbeat')).toEqual([allMonitors]);
    expect(api.mostConcurrent()).toBe(1);

    first.abort();
    second.abort();
    await until('both readers to close', () => first.log.ended && second.log.ended);
    await delay(timing.pollMs * 3);
    await until('poll already in flight to settle', () => api.inFlight() === 0);
    const count = api.polls.length;
    await delay(timing.pollMs * 4);
    expect(api.polls.length).toBe(count);
  }, timeout);

  it('closes a revoked session on logout and sends a fresh snapshot request on reconnect', async () => {
    const api = await listen(auth, { ...timing, reconcileMs: 550 });
    const session = api.cookie(owners[0]);
    const client = await api.connect(session);
    await until('heartbeat and periodic reconciliation', () =>
      client.log.frames.includes(': heartbeat') && client.log.frames.filter((frame) => frame === allMonitors).length >= 2);
    const logout = await fetch(`${api.origin}/api/v1/auth/logout`, {
      method: 'POST', headers: { Cookie: session, Origin: auth.appOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(logout.status).toBe(204);
    await until('revoked stream to close', () => client.log.ended);
    const revoked = await fetch(`${api.origin}/api/v1/events`, { headers: { Cookie: session } });
    expect(revoked.status).toBe(401);
    await revoked.body?.cancel();

    const reconnected = await api.connect(api.cookie(owners[0], 1));
    expect(reconnected.response.status).toBe(200);
    await until('reconnected initial refresh', () => reconnected.log.frames.length > 0);
    expect(reconnected.log.frames[0]).toBe(allMonitors);
  }, timeout);

  it('expires a live session and stops polling the last owner', async () => {
    const api = await listen({ ...auth, ttlSeconds: 6 });
    const client = await api.connect(api.cookie(owners[2]));
    expect(client.response.status).toBe(200);
    await until('initial refresh before expiry', () => client.log.frames.includes(allMonitors));
    await until('expired stream to close', () => client.log.ended);
    expect(client.log.frames.some((frame) => frame === ': heartbeat')).toBe(true);
    await until('in-flight database read to settle', () => api.inFlight() === 0);
    const pollsAtExpiry = api.polls.length;
    await delay(timing.pollMs * 4);
    expect(api.polls.length).toBe(pollsAtExpiry);
  }, timeout);
});
