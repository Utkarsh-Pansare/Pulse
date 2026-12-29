import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';
import { hashPassword, sessionCookieOptions, signSession, verifyPassword, verifySession } from '../../src/modules/auth/session.js';

const secret = randomBytes(32).toString('hex');
const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: secret });
const getPool = vi.fn(async () => { throw new Error('Private database details'); });
const api = request(createApp({ auth, getPool }));
const register = '/api/v1/auth/register';
const me = '/api/v1/auth/me';
const userId = randomUUID();

describe('account request validation', () => {
  it.each([undefined, 'null', 'http://localhost:5173.example.test'])('rejects origin %s before reading JSON', async (origin) => {
    const call = api.post(register).type('json').send('{');
    if (origin !== undefined) {
      call.set('Origin', origin);
    }
    const response = await call.expect(403).expect('Cache-Control', 'no-store');
    expect(response.body.error.code).toBe('ORIGIN_REJECTED');
  });

  it('also requires an origin on bodyless writes', async () => {
    const response = await api.post('/api/v1/auth/logout').expect(403);
    expect(response.body.error.code).toBe('ORIGIN_REJECTED');
  });

  it('maps malformed JSON without exposing the body', async () => {
    const response = await api.post(register).set('Origin', auth.appOrigin).type('json').send('{').expect(400);
    expect(response.body).toEqual({ error: { code: 'INVALID_JSON', message: 'Request body must contain valid JSON.' } });
  });

  it('rejects a non-JSON request body', async () => {
    const response = await api.post(register).set('Origin', auth.appOrigin).type('text/plain').send('a=b').expect(415);
    expect(response.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it.each([
    ['extra fields', { name: 'Ada', email: 'ada@example.test', password: 'a good password', role: 'admin' }, 'body'],
    ['non-object JSON', ['Ada'], 'body'],
    ['blank trimmed name', { name: ' ', email: 'ada@example.test', password: 'a good password' }, 'name'],
    ['invalid email', { name: 'Ada', email: 'ada@-invalid.test', password: 'a good password' }, 'email'],
    ['short password', { name: 'Ada', email: 'ada@example.test', password: 'short' }, 'password'],
    ['long password', { name: 'Ada', email: 'ada@example.test', password: 'x'.repeat(129) }, 'password'],
  ])('rejects %s', async (_test, input, field) => {
    const response = await api.post(register).set('Origin', auth.appOrigin).send(input).expect(400);
    expect(response.body.error).toMatchObject({ code: 'VALIDATION_ERROR', fields: { [field]: expect.any(String) } });
  });

  it('rejects unsupported query parameters on public account routes', async () => {
    const response = await api.post(`${register}?unused=1`).set('Origin', auth.appOrigin).send({}).expect(400);
    expect(response.body.error.fields.query).toEqual(expect.any(String));
  });

  it('returns the JSON API 404', async () => {
    const response = await api.get('/api/v1/missing').expect(404);
    expect(response.body.error.code).toBe('NOT_FOUND');
  });
});

describe('account sessions', () => {
  it('rejects a missing cookie and ignores a token in the query string', async () => {
    const response = await api.get(me).query({ token: signSession(auth, userId, 0) }).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it.each([
    ['invalid token', 'bad-token'],
    ['expired token', jwt.sign({ sub: userId, ver: 0 }, auth.secret, { expiresIn: -1 })],
    ['missing expiry', jwt.sign({ sub: userId, ver: 0 }, auth.secret)],
    ['wrong algorithm', jwt.sign({ sub: userId, ver: 0 }, auth.secret, { algorithm: 'HS384', expiresIn: 60 })],
    ['wrong signature', jwt.sign({ sub: userId, ver: 0 }, randomBytes(32), { expiresIn: 60 })],
    ['invalid version type', jwt.sign({ sub: userId, ver: '0' }, auth.secret, { expiresIn: 60 })],
    ['invalid subject', signSession(auth, 'not-a-uuid', 0)],
  ])('rejects an %s before accessing the database', async (_test, token) => {
    getPool.mockClear();
    const response = await api.get(me).set('Cookie', `pulse_session=${token}`).expect(401);
    expect(response.body.error.code).toBe('UNAUTHENTICATED');
    expect(getPool).not.toHaveBeenCalled();
  });

  it('keeps database failures distinct from failed authentication', async () => {
    const token = signSession(auth, userId, 2);
    expect(verifySession(auth, token)).toEqual({ userId, version: 2 });
    const response = await api.get(me).set('Cookie', `pulse_session=${token}`).expect(500);
    expect(response.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
  });

  it('uses host-only Secure cookie attributes in production', () => {
    const production = validateAuthEnvironment({ NODE_ENV: 'production', APP_ORIGIN: 'https://pulse.example.test', JWT_SECRET: secret });
    expect(sessionCookieOptions(production)).toEqual({ httpOnly: true, path: '/', sameSite: 'lax', secure: true });
    expect(sessionCookieOptions(auth).secure).toBe(false);
    expect(auth.ttlSeconds).toBe(86400);
  });

  it('requires an explicit production origin, a valid secret, and a positive lifetime', () => {
    expect(() => validateAuthEnvironment({ NODE_ENV: 'production', JWT_SECRET: secret })).toThrow(/APP_ORIGIN/);
    expect(() => validateAuthEnvironment({ APP_ORIGIN: 'https://pulse.example.test/path', JWT_SECRET: secret })).toThrow(/APP_ORIGIN/);
    expect(() => validateAuthEnvironment({})).toThrow(/JWT_SECRET/);
    expect(() => validateAuthEnvironment({ JWT_SECRET: secret, JWT_TTL_SECONDS: '0' })).toThrow(/JWT_TTL_SECONDS/);
  });

  it('hashes passwords as entered with Argon2id and independent salts', async () => {
    const password = '  a good password  ';
    const first = await hashPassword(password);
    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await hashPassword(password)).not.toBe(first);
    expect(await verifyPassword(first, password)).toBe(true);
    expect(await verifyPassword(first, password.trim())).toBe(false);
  });
});
