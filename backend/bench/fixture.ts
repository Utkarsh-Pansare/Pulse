import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { withTransaction } from '../src/db/pool.js';
import type { ScopeCounts } from './metrics.js';

export async function countKeys(client: Redis, pattern: string) {
  let cursor = '0';
  const keys = new Set<string>();
  do {
    const [next, found] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', '100');
    cursor = next;
    for (const key of found) keys.add(key);
  } while (cursor !== '0');
  return keys.size;
}

export async function countFixtures(pool: Pool, owner: string) {
  const { rows } = await pool.query<ScopeCounts>(`WITH owned AS (SELECT id FROM monitors WHERE user_id = $1),
      incidents AS (SELECT i.id FROM incidents i WHERE i.monitor_id IN (SELECT id FROM owned))
    SELECT (SELECT count(*)::int FROM users WHERE id = $1) AS owners,
      (SELECT count(*)::int FROM owned) AS monitors,
      (SELECT count(*)::int FROM check_results WHERE monitor_id IN (SELECT id FROM owned)) AS checks,
      (SELECT count(*)::int FROM monitor_runs WHERE monitor_id IN (SELECT id FROM owned)) AS slots,
      (SELECT count(*)::int FROM incidents) AS incidents,
      (SELECT count(*)::int FROM notifications WHERE incident_id IN (SELECT id FROM incidents)) AS notifications`, [owner]);
  return rows[0];
}

export function removeFixtures(pool: Pool, owner: string, lockMonitors = false) {
  return withTransaction(pool, async (client) => {
    const owned = 'SELECT id FROM monitors WHERE user_id = $1';
    if (lockMonitors) await client.query(`${owned} ORDER BY id FOR UPDATE`, [owner]);
    for (const table of ['notifications', 'incident_events']) {
      await client.query(`DELETE FROM ${table} WHERE incident_id IN (SELECT id FROM incidents WHERE monitor_id IN (${owned}))`, [owner]);
    }
    for (const table of ['incidents', 'check_results', 'monitor_runs']) {
      await client.query(`DELETE FROM ${table} WHERE monitor_id IN (${owned})`, [owner]);
    }
    await client.query('DELETE FROM monitors WHERE user_id = $1', [owner]);
    await client.query('DELETE FROM users WHERE id = $1', [owner]);
  });
}
