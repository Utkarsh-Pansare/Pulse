import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createTestPool } from '../../src/db/pool.js';

const auth = validateAuthEnvironment({
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://pulse.example.test',
  JWT_SECRET: randomBytes(32).toString('hex'),
  JWT_TTL_SECONDS: '600',
});
const base = '/api/v1/auth';
const password = '  original test password  ';
const dbTimeout = 30_000;

describe('account routes on pulse_test', () => {
  let pool: Pool;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    pool = await createTestPool();
    await runMigrations(pool);
    api = request(createApp({ auth, getPool: async () => pool }));
  }, dbTimeout);

  afterAll(async () => {
    await pool?.end();
  });

  async function withFixture(run: (email: string) => Promise<void>) {
    const email = `phase02-${randomUUID()}@example.test`;
    try {
      await run(email);
    } finally {
      await pool.query('DELETE FROM users WHERE email = $1', [email]);
    }
  }

  function register(email: string) {
    return api.post(`${base}/register`).set('Origin', auth.appOrigin).send({
      name: '  Ada Lovelace  ', email: ` ${email.toUpperCase()} `, password,
    });
  }

  function login(email: string, suppliedPassword = password) {
    return api.post(`${base}/login`).set('Origin', auth.appOrigin).send({ email, password: suppliedPassword });
  }

  async function signInTwice(email: string) {
    const first = (await login(email).expect(200)).headers['set-cookie'][0].split(';', 1)[0];
    // Separate issuance timestamps so the check replays two distinct signed tokens.
    await delay(1000);
    const second = (await login(email).expect(200)).headers['set-cookie'][0].split(';', 1)[0];
    expect(second).not.toBe(first);
    return [first, second];
  }

  function profile(cookie: string) {
    return api.get(`${base}/me`).set('Cookie', cookie);
  }

  function expectClearedCookie(header: string) {
    expect(header).toMatch(/^pulse_session=;/);
    expect(header).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(header).toContain('Path=/');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Secure');
    expect(header).not.toContain('Domain=');
  }

  it('registers a normalized public user and rejects a concurrent duplicate', async () => {
    await withFixture(async (email) => {
      const responses = await Promise.all([register(email), register(email)]);
      const [created, duplicate] = responses.sort((first, second) => first.status - second.status);
      expect(created.status).toBe(201);
      expect(created.headers['set-cookie']).toBeUndefined();
      expect(created.headers['cache-control']).toBe('no-store');
      expect(created.body).toEqual({ data: {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        name: 'Ada Lovelace',
        email,
        createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/),
        updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.+Z$/),
      } });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.error.code).toBe('EMAIL_IN_USE');
    });
  }, dbTimeout);

  it('returns identical login failures and supports private name-only profile edits', async () => {
    await withFixture(async (email) => {
      const registered = await register(email).expect(201);
      const unknown = await login(`unknown-${randomUUID()}@example.test`).expect(401);
      const incorrect = await login(email, password.trim()).expect(401);
      expect(unknown.body).toEqual(incorrect.body);
      expect(incorrect.body.error.code).toBe('INVALID_CREDENTIALS');

      const response = await login(` ${email.toUpperCase()} `).expect(200).expect('Cache-Control', 'no-store');
      expect(response.body).toEqual(registered.body);
      const [header] = response.headers['set-cookie'];
      expect(header).toMatch(/^pulse_session=[^;]+;/);
      expect(header).toContain('Max-Age=600');
      expect(header).toContain('Path=/');
      expect(header).toContain('HttpOnly');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Secure');
      expect(header).not.toContain('Domain=');

      const cookie = header.split(';', 1)[0];
      const current = await profile(cookie).expect(200).expect('Cache-Control', 'no-store');
      expect(current.body).toEqual(registered.body);
      const update = () => api.patch(`${base}/me`).set('Origin', auth.appOrigin).set('Cookie', cookie);
      await update().send({ name: 'Changed', email: 'other@example.test' }).expect(400);
      await update().send({}).expect(400);
      const updated = await update().send({ name: '  Ada Byron  ' }).expect(200);
      expect(updated.body).toEqual({ data: {
        ...current.body.data, name: 'Ada Byron', updatedAt: expect.any(String),
      } });
      expect(Date.parse(updated.body.data.updatedAt)).toBeGreaterThanOrEqual(Date.parse(current.body.data.updatedAt));
      expect((await profile(cookie).expect(200)).body).toEqual(updated.body);
    });
  }, dbTimeout);

  it('clears the logout cookie and rejects both previously issued cookies', async () => {
    await withFixture(async (email) => {
      await register(email).expect(201);
      const cookies = await signInTwice(email);
      const logout = await api.post(`${base}/logout`).set('Origin', auth.appOrigin).set('Cookie', cookies[0]).expect(204);
      expect(logout.text).toBe('');
      expectClearedCookie(logout.headers['set-cookie'][0]);
      for (const cookie of cookies) {
        const replay = await profile(cookie).expect(401);
        expect(replay.body.error.code).toBe('UNAUTHENTICATED');
      }
    });
  }, dbTimeout);

  it('preserves sessions after a wrong current password and revokes both after a change', async () => {
    await withFixture(async (email) => {
      await register(email).expect(201);
      const cookies = await signInTwice(email);
      const newPassword = '  replacement test password  ';
      const change = (currentPassword: string) => api.post(`${base}/password`)
        .set('Origin', auth.appOrigin).set('Cookie', cookies[0]).send({ currentPassword, newPassword });

      const rejected = await change(password.trim()).expect(401);
      expect(rejected.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(rejected.headers['set-cookie']).toBeUndefined();
      for (const cookie of cookies) {
        await profile(cookie).expect(200);
      }

      const changed = await change(password).expect(204);
      expect(changed.text).toBe('');
      expectClearedCookie(changed.headers['set-cookie'][0]);
      for (const cookie of cookies) {
        const replay = await profile(cookie).expect(401);
        expect(replay.body.error.code).toBe('UNAUTHENTICATED');
      }
      await login(email).expect(401);
      await login(email, newPassword).expect(200);
    });
  }, dbTimeout);
});
