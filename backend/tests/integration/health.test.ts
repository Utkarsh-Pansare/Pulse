import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { validateAuthEnvironment } from '../../src/config/env.js';

const app = createApp({
  auth: validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') }),
  getPool: async () => { throw new Error('Liveness must not access the database.'); },
});

describe('GET /health', () => {
  it('returns only the liveness status', async () => {
    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json\b/);
    expect(response.text).toBe('{"status":"ok"}');
  });

  it('has no versioned route', async () => {
    await request(app).get('/api/v1/health').expect(404);
  });
});
