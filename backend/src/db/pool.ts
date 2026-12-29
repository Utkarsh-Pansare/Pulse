import pg, { type Pool, type PoolClient } from 'pg';
import { loadDatabaseTargets } from '../config/env.js';

type DatabaseTarget = ReturnType<typeof loadDatabaseTargets>['development' | 'test'];

async function createVerifiedPool(target: DatabaseTarget): Promise<Pool> {
  const pool = new pg.Pool({
    connectionString: target.connectionString,
    max: 3,
    connectionTimeoutMillis: 10_000,
    async onConnect(client) {
      const { rows } = await client.query<{ database: string }>('SELECT current_database() AS database');
      if (rows[0]?.database !== target.database) {
        throw new Error(`Connected database did not match ${target.database}.`);
      }
    },
  });

  try {
    const client = await pool.connect();
    client.release();
    return pool;
  } catch (error) {
    await pool.end();
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : '';
    throw new Error(`Could not connect to and verify ${target.database}${reason}.`);
  }
}

export function createDevelopmentPool() {
  return createVerifiedPool(loadDatabaseTargets().development);
}

export function createTestPool() {
  return createVerifiedPool(loadDatabaseTargets().test);
}

export async function withTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let discardClient = false;

  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discardClient = true;
    }
    throw error;
  } finally {
    client.release(discardClient);
  }
}
