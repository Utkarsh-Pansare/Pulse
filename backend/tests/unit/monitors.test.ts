import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment, validateMonitorEnvironment } from '../../src/config/env.js';
import { validateTarget } from '../../src/modules/monitors/target.js';
import { signSession } from '../../src/modules/auth/session.js';
import { initialDueAt, normalIntervalMs } from '../../src/scheduling/policy.js';

const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const config = validateMonitorEnvironment({
  NODE_ENV: 'test', ALLOWED_MONITOR_ORIGINS: 'HTTPS://API.EXAMPLE.TEST:443, http://other.example.test:8080',
  SIMULATOR_ORIGIN: 'http://127.0.0.1:4000',
});
const ownerId = randomUUID();
const cookie = `pulse_session=${signSession(auth, ownerId, 0)}`;
const query = vi.fn(async () => ({ rows: [{ id: ownerId, token_version: 0 }] }));
const connect = vi.fn(async () => { throw new Error('Offline tests cannot open a database connection.'); });
const pool = { query, connect } as unknown as Pool;
const api = request(createApp({ auth, monitors: config, getPool: async () => pool }));
const base = '/api/v1/monitors';
const valid = { name: 'Health', url: 'https://api.example.test/health', priority: 'LOW', latencyThresholdMs: 1999 };

describe('monitor policy configuration', () => {
  it('defaults to a quota of 100 and denies regular targets with an empty allowlist', () => {
    const empty = validateMonitorEnvironment({});
    expect(empty.limit).toBe(100);
    expect(() => validateTarget(valid.url, empty)).toThrow(expect.objectContaining({ code: 'TARGET_NOT_ALLOWED' }));
  });

  it.each(['0', '-1', '1.5', 'Infinity', '9007199254740992'])('rejects quota %s', (limit) => {
    expect(() => validateMonitorEnvironment({ MONITOR_LIMIT: limit })).toThrow(/MONITOR_LIMIT/);
  });

  it.each([
    'https://api.example.test/path', 'https://api.example.test?', 'https://api.example.test:',
    'https://user@api.example.test', 'https://api.example.test,', 'ftp://api.example.test',
    'http://localhost', 'http://node.internal', 'http://node.local', 'http://127.1',
    'http://10.0.0.1', 'http://8.8.8.8', 'http://[::1]',
  ])('rejects configured regular origin %s', (origin) => {
    expect(() => validateMonitorEnvironment({ ALLOWED_MONITOR_ORIGINS: origin })).toThrow(/ALLOWED_MONITOR_ORIGINS/);
  });

  it('restricts the simulator to a loopback origin outside production', () => {
    expect(() => validateMonitorEnvironment({ SIMULATOR_ORIGIN: 'http://sim.example.test:4000' })).toThrow(/SIMULATOR_ORIGIN/);
    expect(() => validateMonitorEnvironment({ NODE_ENV: 'production', SIMULATOR_ORIGIN: 'http://localhost:4000' })).toThrow(/SIMULATOR_ORIGIN/);
    const ipv6 = validateMonitorEnvironment({ SIMULATOR_ORIGIN: 'http://[::1]:4000' });
    expect(validateTarget('http://[::1]:4000/health', ipv6)).toBe('http://[::1]:4000/health');
  });
});

describe('monitor URLs and initial timing', () => {
  it('normalizes approved origins and preserves paths and queries', () => {
    expect(validateTarget('HTTPS://API.EXAMPLE.TEST:443/a?q=1', config)).toBe('https://api.example.test/a?q=1');
    expect(validateTarget('http://other.example.test:8080/', config)).toBe('http://other.example.test:8080/');
    expect(validateTarget('http://127.0.0.1:4000/probe', config)).toBe('http://127.0.0.1:4000/probe');
  });

  it.each([
    'http://api.example.test/x', 'https://api.example.test:444/x', 'https://api.example.test.other.test/x',
    'https://sub.api.example.test/x', 'http://127.0.0.1:4001/x', 'http://localhost:4000/x',
    'http://169.254.169.254/x', 'http://[::ffff:127.0.0.1]:4000/x', 'ftp://api.example.test/x',
    'https://user:pass@api.example.test/x', 'https://@api.example.test/x', 'https://api.example.test/x#',
  ])('denies a well-formed disallowed target %s', (url) => {
    expect(() => validateTarget(url, config)).toThrow(expect.objectContaining({ status: 403, code: 'TARGET_NOT_ALLOWED' }));
  });

  it.each(['', '/health', 'https:api.example.test', 'https:// api.example.test', 'https://api.example.test/%zz'])('rejects malformed URL %s', (url) => {
    expect(() => validateTarget(url, config)).toThrow(expect.objectContaining({ status: 400, code: 'VALIDATION_ERROR' }));
  });

  it('staggers initial checks within each normal interval using supplied time and randomness', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(normalIntervalMs).toEqual({ CRITICAL: 5000, STANDARD: 30000, LOW: 60000 });
    expect(initialDueAt('CRITICAL', now, 0).getTime()).toBe(now);
    expect(initialDueAt('STANDARD', now, 0.5).getTime()).toBe(now + 15_000);
    expect(initialDueAt('LOW', now, 0.999999).getTime()).toBe(now + 59_999);
  });
});

describe('monitor request validation', () => {
  it('requires authentication and an exact write Origin', async () => {
    await api.get(base).expect(401).expect('Cache-Control', 'no-store');
    const response = await api.post(base).set('Cookie', cookie).set('Origin', 'http://wrong.example.test').send(valid).expect(403);
    expect(response.body.error.code).toBe('ORIGIN_REJECTED');
  });

  it.each([
    [{ health: 'HEALTHY' }, 'body'], [{ userId: ownerId }, 'body'], [{ nextCheckAt: null }, 'body'],
    [{ name: ' ' }, 'name'], [{ name: 'x'.repeat(101) }, 'name'], [{ priority: 'low' }, 'priority'],
    [{ schedulingMode: null }, 'schedulingMode'], [{ notificationsEnabled: 'false' }, 'notificationsEnabled'],
    [{ latencyThresholdMs: 0 }, 'latencyThresholdMs'], [{ latencyThresholdMs: 2000 }, 'latencyThresholdMs'],
    [{ latencyThresholdMs: 1.5 }, 'latencyThresholdMs'], [{ latencyThresholdMs: '1' }, 'latencyThresholdMs'],
    [{ url: '/health' }, 'url'],
  ])('rejects invalid create input %j', async (overrides, field) => {
    const response = await api.post(base).set('Cookie', cookie).set('Origin', auth.appOrigin).send({ ...valid, ...overrides }).expect(400);
    expect(response.body.error.fields).toHaveProperty(field);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(['page=0', 'limit=101', 'limit=1&limit=2', 'status=active', 'priority=HIGH', 'health=BAD', 'ownerId=1'])(
    'rejects invalid list query %s', async (queryString) => {
      const response = await api.get(`${base}?${queryString}`).set('Cookie', cookie).expect(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    },
  );

  it.each(['not-a-uuid', '%ff'])('rejects malformed ID %s', async (id) => {
    const response = await api.get(`${base}/${id}`).set('Cookie', cookie).expect(400);
    expect(response.body.error.fields.id).toBeDefined();
  });

  it('rejects empty edits, URL changes and extra status fields', async () => {
    const id = randomUUID();
    const patch = (path: string) => api.patch(path).set('Cookie', cookie).set('Origin', auth.appOrigin);
    await patch(`${base}/${id}`).send({}).expect(400);
    await patch(`${base}/${id}`).send({ url: valid.url }).expect(400);
    await patch(`${base}/${id}/status`).send({ status: 'ACTIVE', name: 'Other' }).expect(400);
    await patch(`${base}/${id}/status?unknown=1`).send({ status: 'ACTIVE' }).expect(400);
  });
});
