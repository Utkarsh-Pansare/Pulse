import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import { databaseNow, finishGap, isCurrent, type RunMonitor, type RunSlot } from '../modules/checks/runs.js';
import { checksQueueName, dispatchJobId, type ChecksQueue } from '../queues/index.js';
import { normalIntervalMs, priorityRank } from './policy.js';

const batchLimit = 50;
type DispatchOptions = { rate: number; leaseMs: number; priorityAgingMs: number; monitorIds?: string[] };
type DispatchAttempt = Pick<RunSlot, 'monitor_id' | 'run_id' | 'dispatch_attempt'>;

const scheduledWindowMs = `CASE
  WHEN m.priority = 'CRITICAL' THEN ${normalIntervalMs.CRITICAL}
  WHEN m.priority = 'STANDARD' THEN ${normalIntervalMs.STANDARD}
  ELSE ${normalIntervalMs.LOW} END`;
const windowMs = `CASE WHEN r.kind = 'MANUAL' THEN $2::integer ELSE (${scheduledWindowMs}) END`;
const dueAt = 'COALESCE(r.scheduled_at, m.next_check_at)';
const eligibleForDispatch = `m.status = 'ACTIVE'
  AND ${dueAt} <= $3::timestamptz
  AND ${dueAt} + (${windowMs}) * interval '1 millisecond' > $3::timestamptz
  AND (r.run_id IS NULL OR (m.revision = r.revision AND (
    (r.state = 'PENDING' AND r.dispatch_after <= $3::timestamptz)
    OR (r.state = 'RUNNING' AND r.kind = 'SCHEDULED' AND r.lease_until <= $3::timestamptz)
  )))`;

// A fixed monitor starts at the same rank as every other fixed monitor.
const effectiveRank = `LEAST(${priorityRank.CRITICAL}, (CASE
  WHEN m.scheduling_mode = 'FIXED' THEN ${priorityRank.STANDARD}
  WHEN m.priority = 'CRITICAL' THEN ${priorityRank.CRITICAL}
  WHEN m.priority = 'STANDARD' THEN ${priorityRank.STANDARD}
  ELSE ${priorityRank.LOW} END)
  + FLOOR(GREATEST(0, EXTRACT(EPOCH FROM ($3::timestamptz - ${dueAt}))) * 1000 / $4::integer))`;

function reconcileRuns(pool: Pool, { leaseMs, monitorIds }: DispatchOptions, tickAt?: Date) {
  return withTransaction(pool, async (client) => {
    const now = tickAt ?? await databaseNow(client);
    const { rows: monitors } = await client.query<RunMonitor & { next_check_at: Date | null }>(
      `SELECT m.* FROM monitors m LEFT JOIN monitor_runs r ON r.monitor_id = m.id
       WHERE ($1::uuid[] IS NULL OR m.id = ANY($1)) AND (
         (r.state = 'RUNNING' AND r.lease_until <= $3::timestamptz AND
           (r.kind = 'MANUAL' OR m.status <> 'ACTIVE' OR m.revision <> r.revision
             OR r.scheduled_at + (${windowMs}) * interval '1 millisecond' <= $3::timestamptz))
         OR (r.state = 'PENDING' AND r.scheduled_at + (${windowMs}) * interval '1 millisecond' <= $3::timestamptz)
         OR (r.run_id IS NULL AND m.status = 'ACTIVE'
           AND m.next_check_at + (${scheduledWindowMs}) * interval '1 millisecond' <= $3::timestamptz)
       )
       ORDER BY r.run_id IS NULL, COALESCE(r.lease_until, r.dispatch_after, m.next_check_at), m.id
       LIMIT $4 FOR UPDATE OF m SKIP LOCKED`,
      [monitorIds, leaseMs, now, batchLimit],
    );
    if (!monitors.length) return now;
    const { rows } = await client.query<RunSlot>(
      'SELECT * FROM monitor_runs WHERE monitor_id = ANY($1::uuid[]) FOR UPDATE', [monitors.map(({ id }) => id)],
    );
    const slots = new Map(rows.map((slot) => [slot.monitor_id, slot]));
    for (const monitor of monitors) {
      const slot = slots.get(monitor.id);
      if (!slot) {
        const due = monitor.next_check_at;
        if (monitor.status === 'ACTIVE' && due && due.getTime() + normalIntervalMs[monitor.priority] <= now.getTime()) {
          await finishGap(client, {
            monitor_id: monitor.id, run_id: randomUUID(), revision: monitor.revision,
            kind: 'SCHEDULED', scheduled_at: due, started_at: null,
          }, 'MISSED', now, monitor);
        }
        continue;
      }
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
    return now;
  });
}

function prepareDispatch(pool: Pool, limit: number, { leaseMs, monitorIds, priorityAgingMs }: DispatchOptions, now: Date) {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string; run_id: string | null }>(
      `SELECT m.id, r.run_id FROM monitors m LEFT JOIN monitor_runs r ON r.monitor_id = m.id
       WHERE ($1::uuid[] IS NULL OR m.id = ANY($1)) AND ${eligibleForDispatch}
       ORDER BY ${effectiveRank} DESC, ${dueAt}, m.id LIMIT $5 FOR UPDATE OF m SKIP LOCKED`,
      [monitorIds, leaseMs, now, priorityAgingMs, limit],
    );
    if (!rows.length) return [];
    const delay = Math.min(5000, Math.floor(leaseMs / 3));
    // Recheck each selected slot after locking its monitor. A retry keeps the same run identity.
    const { rows: attempts } = await client.query<DispatchAttempt>(
      `INSERT INTO monitor_runs AS slot (monitor_id, run_id, revision, kind, scheduled_at, dispatch_attempt, dispatch_after)
       SELECT m.id, picked.run_id, m.revision, COALESCE(r.kind, 'SCHEDULED'), ${dueAt},
         1, clock_timestamp() + $4::integer * interval '1 millisecond'
       FROM unnest($1::uuid[], $5::uuid[], $6::uuid[]) AS picked(id, previous_run_id, run_id)
       JOIN monitors m ON m.id = picked.id
       LEFT JOIN monitor_runs r ON r.monitor_id = m.id
       WHERE r.run_id IS NOT DISTINCT FROM picked.previous_run_id AND ${eligibleForDispatch}
       ON CONFLICT (monitor_id) DO UPDATE SET dispatch_attempt = slot.dispatch_attempt + 1,
         dispatch_after = EXCLUDED.dispatch_after, state = 'PENDING',
         execution_token = NULL, started_at = NULL, lease_until = NULL
       WHERE slot.run_id = EXCLUDED.run_id AND slot.revision = EXCLUDED.revision
       RETURNING slot.monitor_id, slot.run_id, slot.dispatch_attempt`,
      [rows.map(({ id }) => id), leaseMs, now, delay, rows.map(({ run_id }) => run_id),
        rows.map(({ run_id }) => run_id ?? randomUUID())],
    );
    const byMonitor = new Map(attempts.map((attempt) => [attempt.monitor_id, attempt]));
    return rows.flatMap(({ id }) => byMonitor.get(id) ?? []);
  });
}

export async function dispatchChecks(
  pool: Pool, queue: Pick<ChecksQueue, 'getJobCounts' | 'addBulk' | 'isPaused'>, options: DispatchOptions, tickAt?: Date,
) {
  const now = await reconcileRuns(pool, options, tickAt);
  const [paused, counts] = await Promise.all([queue.isPaused(), queue.getJobCounts('waiting', 'active', 'delayed')]);
  if (paused) return;
  const backlog = Object.values(counts).reduce((total, count) => total + count, 0);
  const capacity = Math.min(batchLimit, Math.min(500, options.rate * 2) - backlog);
  if (capacity <= 0) return;

  const attempts = await prepareDispatch(pool, capacity, options, now);
  if (attempts.length) {
    await queue.addBulk(attempts.map(({ run_id, dispatch_attempt }) => ({
      name: checksQueueName,
      data: { runId: run_id },
      opts: { jobId: dispatchJobId(run_id, dispatch_attempt) },
    })));
  }
}
