import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import { databaseNow, finishGap, isCurrent, type RunMonitor, type RunSlot } from '../modules/checks/runs.js';
import { checksQueueName, dispatchJobId, type ChecksQueue } from '../queues/index.js';
import { normalIntervalMs } from './policy.js';

const batchLimit = 50;
type DispatchOptions = { rate: number; leaseMs: number; monitorIds?: string[] };
type DispatchAttempt = Pick<RunSlot, 'monitor_id' | 'run_id' | 'dispatch_attempt'>;

const windowMs = `CASE WHEN r.kind = 'MANUAL' THEN $2::integer
  WHEN m.priority = 'CRITICAL' THEN ${normalIntervalMs.CRITICAL}
  WHEN m.priority = 'STANDARD' THEN ${normalIntervalMs.STANDARD}
  ELSE ${normalIntervalMs.LOW} END`;

async function reconcileRuns(pool: Pool, { leaseMs, monitorIds }: DispatchOptions) {
  await withTransaction(pool, async (client) => {
    const { rows: monitors } = await client.query<RunMonitor>(
      `SELECT m.* FROM monitor_runs r JOIN monitors m ON m.id = r.monitor_id
       WHERE ($1::uuid[] IS NULL OR m.id = ANY($1)) AND (
         (r.state = 'RUNNING' AND r.lease_until <= statement_timestamp() AND
           (r.kind = 'MANUAL' OR m.status <> 'ACTIVE' OR m.revision <> r.revision
             OR r.scheduled_at + (${windowMs}) * interval '1 millisecond' <= statement_timestamp()))
         OR (r.state = 'PENDING' AND r.scheduled_at + (${windowMs}) * interval '1 millisecond' <= statement_timestamp())
       )
       ORDER BY COALESCE(r.lease_until, r.dispatch_after), m.id
       LIMIT $3 FOR UPDATE OF m SKIP LOCKED`,
      [monitorIds, leaseMs, batchLimit],
    );
    if (!monitors.length) return;
    const { rows } = await client.query<RunSlot>(
      'SELECT * FROM monitor_runs WHERE monitor_id = ANY($1::uuid[]) FOR UPDATE', [monitors.map(({ id }) => id)],
    );
    const slots = new Map(rows.map((slot) => [slot.monitor_id, slot]));
    const now = await databaseNow(client);
    for (const monitor of monitors) {
      const slot = slots.get(monitor.id);
      if (!slot) continue;
      const timely = now.getTime() < slot.scheduled_at.getTime() +
        (slot.kind === 'MANUAL' ? leaseMs : normalIntervalMs[monitor.priority]);
      const current = isCurrent(monitor, slot);
      if (slot.state === 'RUNNING') {
        if (!slot.lease_until || slot.lease_until > now || (current && timely && slot.kind === 'SCHEDULED')) continue;
      } else if (timely) {
        continue;
      }

      if (current || slot.kind === 'MANUAL') {
        const reason = slot.kind === 'MANUAL' ? 'INTERRUPTED' : slot.state === 'RUNNING' ? 'WORKER_LOST' : 'MISSED';
        await finishGap(client, slot, reason, now, current ? monitor : undefined);
      } else {
        await client.query('DELETE FROM monitor_runs WHERE run_id = $1', [slot.run_id]);
      }
    }
  });
}

function reserveDue(pool: Pool, limit: number, monitorIds?: string[]) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT m.id FROM monitors m
       WHERE m.status = 'ACTIVE' AND m.next_check_at <= statement_timestamp()
         AND ($1::uuid[] IS NULL OR m.id = ANY($1))
         AND NOT EXISTS (SELECT 1 FROM monitor_runs r WHERE r.monitor_id = m.id)
       ORDER BY m.next_check_at, m.id LIMIT $2 FOR UPDATE OF m SKIP LOCKED`,
      [monitorIds, limit],
    );
    if (!rows.length) return 0;
    const result = await client.query(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at)
       SELECT m.id, picked.run_id, m.revision, 'SCHEDULED', m.next_check_at FROM monitors m
       JOIN unnest($1::uuid[], $2::uuid[]) AS picked(id, run_id) ON m.id = picked.id
       WHERE m.status = 'ACTIVE' AND m.next_check_at <= statement_timestamp()
       ON CONFLICT (monitor_id) DO NOTHING`,
      [rows.map(({ id }) => id), rows.map(() => randomUUID())],
    );
    return result.rowCount ?? 0;
  });
}

function prepareDispatch(pool: Pool, limit: number, { leaseMs, monitorIds }: DispatchOptions) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `SELECT m.id FROM monitor_runs r JOIN monitors m ON m.id = r.monitor_id
       WHERE ($1::uuid[] IS NULL OR m.id = ANY($1))
         AND ((r.state = 'PENDING' AND r.dispatch_after <= statement_timestamp())
           OR (r.state = 'RUNNING' AND r.kind = 'SCHEDULED' AND r.lease_until <= statement_timestamp()))
         AND m.status = 'ACTIVE' AND m.revision = r.revision
         AND r.scheduled_at + (${windowMs}) * interval '1 millisecond' > statement_timestamp()
       ORDER BY r.scheduled_at, m.id LIMIT $3 FOR UPDATE OF m SKIP LOCKED`,
      [monitorIds, leaseMs, limit],
    );
    if (!rows.length) return [];
    const delay = Math.min(5000, Math.floor(leaseMs / 3));
    // Reset an expired claim and advance its dispatch generation in the same write.
    const { rows: attempts } = await client.query<DispatchAttempt>(
      `UPDATE monitor_runs r SET dispatch_attempt = r.dispatch_attempt + 1,
         dispatch_after = clock_timestamp() + $3 * interval '1 millisecond',
         state = 'PENDING', execution_token = NULL, started_at = NULL, lease_until = NULL
       FROM monitors m WHERE m.id = r.monitor_id AND m.id = ANY($1::uuid[])
         AND ((r.state = 'PENDING' AND r.dispatch_after <= statement_timestamp())
           OR (r.state = 'RUNNING' AND r.kind = 'SCHEDULED' AND r.lease_until <= statement_timestamp()))
         AND m.status = 'ACTIVE' AND m.revision = r.revision
         AND r.scheduled_at + (${windowMs}) * interval '1 millisecond' > statement_timestamp()
       RETURNING r.monitor_id, r.run_id, r.dispatch_attempt`,
      [rows.map(({ id }) => id), leaseMs, delay],
    );
    const byMonitor = new Map(attempts.map((attempt) => [attempt.monitor_id, attempt]));
    return rows.flatMap(({ id }) => byMonitor.get(id) ?? []);
  });
}

export async function dispatchChecks(
  pool: Pool, queue: Pick<ChecksQueue, 'getJobCounts' | 'addBulk' | 'isPaused'>, options: DispatchOptions,
) {
  await reconcileRuns(pool, options);
  const [paused, counts] = await Promise.all([queue.isPaused(), queue.getJobCounts('waiting', 'active', 'delayed')]);
  if (paused) return;
  const backlog = Object.values(counts).reduce((total, count) => total + count, 0);
  const capacity = Math.min(batchLimit, Math.min(500, options.rate * 2) - backlog);
  if (capacity <= 0) return;

  const attempts = await prepareDispatch(pool, capacity, options);
  const available = capacity - attempts.length;
  if (available > 0 && await reserveDue(pool, available, options.monitorIds)) {
    attempts.push(...await prepareDispatch(pool, available, options));
  }
  if (attempts.length) {
    await queue.addBulk(attempts.map(({ run_id, dispatch_attempt }) => ({
      name: checksQueueName,
      data: { runId: run_id },
      opts: { jobId: dispatchJobId(run_id, dispatch_attempt) },
    })));
  }
}
