import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { createDevelopmentPool, withTransaction } from './pool.js';

const migrationsDirectory = new URL('../../migrations/', import.meta.url);

export async function runMigrations(pool: Pool) {
  const filenames = (await readdir(migrationsDirectory))
    .filter((filename) => /^\d{3}_[a-z0-9_]+\.sql$/.test(filename))
    .sort();
  const applied: string[] = [];

  for (const filename of filenames) {
    const sql = await readFile(new URL(filename, migrationsDirectory), 'utf8');
    const didApply = await withTransaction(pool, async (client) => {
      // Serialize the ledger check and write across migration processes.
      await client.query('SELECT pg_advisory_xact_lock(21773, 1)');
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          filename text PRIMARY KEY,
          applied_at timestamptz DEFAULT now()
        )
      `);
      const existing = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [filename]);
      if (existing.rowCount) {
        return false;
      }

      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      return true;
    });

    if (didApply) {
      applied.push(filename);
    }
  }

  return applied;
}

async function main() {
  const pool = await createDevelopmentPool();
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'No pending migrations.');
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: Error) => {
    console.error(`Migration failed: ${error.message}`);
    process.exitCode = 1;
  });
}
