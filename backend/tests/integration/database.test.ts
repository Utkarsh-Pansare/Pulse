import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../../src/db/migrate.js';
import { createTestPool, withTransaction } from '../../src/db/pool.js';

const migrations = [
  '001_users.sql', '002_monitors.sql', '003_monitor_runs_and_results.sql', '004_incidents_and_notifications.sql',
];

function insertUser(client: PoolClient, id: string, email: string) {
  return client.query(
    'INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)',
    [id, 'Phase 01 Fixture', email, 'test-fixture-hash'],
  );
}

describe('isolated Neon database', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = await createTestPool();
    const applied = await runMigrations(pool);
    if (applied.length) {
      console.log(`Applied test migrations: ${applied.join(', ')}`);
    }
  }, 30_000);

  afterAll(async () => {
    await pool?.end();
  });

  it('keeps one ledger entry per file after running migrations twice', async () => {
    expect(await runMigrations(pool)).toEqual([]);

    const result = await pool.query('SELECT filename FROM schema_migrations WHERE filename = ANY($1) ORDER BY filename', [migrations]);
    expect(result.rows).toEqual(migrations.map((filename) => ({ filename })));
  }, 30_000);

  it('rejects duplicate email addresses', async () => {
    const id = randomUUID();
    const duplicateId = randomUUID();
    const email = `${id}@example.test`;

    try {
      await withTransaction(pool, (client) => insertUser(client, id, email));
      await expect(withTransaction(pool, (client) => insertUser(client, duplicateId, email)))
        .rejects.toMatchObject({ code: '23505', constraint: 'users_email_key' });
    } finally {
      await pool.query('DELETE FROM users WHERE id IN ($1, $2)', [id, duplicateId]);
    }
  });

  it('leaves no user after a forced transaction rollback', async () => {
    const id = randomUUID();
    const forcedError = new Error('Forced rollback');

    try {
      await expect(withTransaction(pool, async (client) => {
        await insertUser(client, id, `${id}@example.test`);
        throw forcedError;
      })).rejects.toBe(forcedError);

      const result = await pool.query('SELECT id FROM users WHERE id = $1', [id]);
      expect(result.rows).toEqual([]);
    } finally {
      await pool.query('DELETE FROM users WHERE id = $1', [id]);
    }
  });
});
