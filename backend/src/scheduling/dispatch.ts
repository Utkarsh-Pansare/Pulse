import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import { databaseNow, finishGap, isCurrent, type RunMonitor, type RunSlot } from '../modules/checks/runs.js';
import { checksQueueName, dispatchJobId, type ChecksQueue } from '../queues/index.js';
import { normalIntervalMs, priorityRank } from './policy.js';

const batchLimit = 50;
type DispatchOptions = { rate: number; leaseMs: number; priorityAgingMs: number; monitorIds?: string[] };
type DispatchAttempt = Pick<RunSlot, 'monitor_id' | 'run_id' | 'dispatch_attempt'>;
type PendingRetry = DispatchAttempt & { revision: number; scheduled_at: string; retry_at: string; rank: string; due: Date };
type DispatchQueue = Pick<ChecksQueue, 'getJobCounts' | 'addBulk' | 'isPaused' | 'getJobState'>;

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
const firstDispatchOrWorkerLoss = `AND (r.state IS DISTINCT FROM 'PENDING' OR r.dispatch_attempt = 0)`;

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
    const { rows } = await client.query<{ id: string; run_id: string | null; retry_at: null } | (PendingRetry & { id: string })>(
      `WITH ready AS (
         SELECT m.id, r.run_id, ${effectiveRank} AS rank, ${dueAt} AS due
         FROM monitors m LEFT JOIN monitor_runs r ON r.monitor_id = m.id
         WHERE ($1::uuid[] IS NULL OR m.id = ANY($1)) AND ${eligibleForDispatch} ${firstDispatchOrWorkerLoss}
         ORDER BY rank DESC, due, m.id LIMIT $5 FOR UPDATE OF m SKIP LOCKED
       ), pending AS (
         SELECT m.id, r.monitor_id, r.run_id, r.revision, r.dispatch_attempt, r.scheduled_at, r.dispatch_after,
           ${effectiveRank} AS rank, ${dueAt} AS due
         FROM monitors m JOIN monitor_runs r ON r.monitor_id = m.id
         WHERE ($1::uuid[] IS NULL OR m.id = ANY($1)) AND ${eligibleForDispatch}
           AND r.state = 'PENDING' AND r.dispatch_attempt > 0
         ORDER BY r.dispatch_after, rank DESC, due, m.id
         LIMIT CASE WHEN (SELECT count(*) FROM ready) < $5 THEN ${batchLimit} ELSE 0 END
       )
       SELECT id, run_id, rank, due, NULL AS monitor_id, NULL AS revision,
         NULL AS dispatch_attempt, NULL AS scheduled_at, NULL AS retry_at FROM ready
       UNION ALL
       SELECT id, run_id, rank, due, monitor_id, revision, dispatch_attempt,
         scheduled_at::text, dispatch_after::text FROM pending
       ORDER BY retry_at NULLS FIRST, rank DESC, due, id`,
      [monitorIds, leaseMs, now, priorityAgingMs, limit],
    );
    const retries = rows.filter((row): row is PendingRetry & { id: string } => row.retry_at !== null);
    const ready = rows.filter(row => row.retry_at === null);
    if (!ready.length) return { attempts: [], retries };
    const delay = Math.min(5000, Math.floor(leaseMs / 3));
    // Recheck each selected slot after locking its monitor. A retry keeps the same run identity.
    const { rows: attempts } = await client.query<DispatchAttempt>(
      `INSERT INTO monitor_runs AS slot (monitor_id, run_id, revision, kind, scheduled_at, dispatch_attempt, dispatch_after)
       SELECT m.id, picked.run_id, m.revision, COALESCE(r.kind, 'SCHEDULED'), ${dueAt},
         1, clock_timestamp() + $4::integer * interval '1 millisecond'
       FROM unnest($1::uuid[], $5::uuid[], $6::uuid[]) AS picked(id, previous_run_id, run_id)
       JOIN monitors m ON m.id = picked.id
       LEFT JOIN monitor_runs r ON r.monitor_id = m.id
       WHERE r.run_id IS NOT DISTINCT FROM picked.previous_run_id AND ${eligibleForDispatch} ${firstDispatchOrWorkerLoss}
       ON CONFLICT (monitor_id) DO UPDATE SET dispatch_attempt = slot.dispatch_attempt + 1,
         dispatch_after = EXCLUDED.dispatch_after, state = 'PENDING',
         execution_token = NULL, started_at = NULL, lease_until = NULL
       WHERE slot.run_id = EXCLUDED.run_id AND slot.revision = EXCLUDED.revision
       RETURNING slot.monitor_id, slot.run_id, slot.dispatch_attempt`,
      [ready.map(({ id }) => id), leaseMs, now, delay, ready.map(({ run_id }) => run_id),
        ready.map(({ run_id }) => run_id ?? randomUUID())],
    );
    const byMonitor = new Map(attempts.map((attempt) => [attempt.monitor_id, attempt]));
    return { attempts: ready.flatMap(({ id }) => byMonitor.get(id) ?? []), retries };
  });
}

async function retryPending(pool: Pool, queue: DispatchQueue, pending: PendingRetry[], capacity: number, leaseMs: number, tickAt?: Date) {
  const replaceable = await Promise.all(pending.map(async row => {
    try {
      const state = await queue.getJobState(dispatchJobId(row.run_id, row.dispatch_attempt));
      return state === 'unknown' || state === 'completed' || state === 'failed';
    } catch {
      return false;
    }
  }));
  const recover = pending.filter((_, i) => replaceable[i]).sort((a, b) =>
    Number(b.rank) - Number(a.rank) || +a.due - +b.due || a.monitor_id.localeCompare(b.monitor_id));
  const decisions = [...recover.slice(0, capacity).map(row => ({ ...row, requeue: true })),
    ...pending.filter((_, i) => !replaceable[i]).map(row => ({ ...row, requeue: false }))];
  if (!decisions.length) return [];

  const delay = Math.min(5000, Math.floor(leaseMs / 3));
  return withTransaction(pool, async client => {
    // Lock monitors first and recheck the exact pending generation and timing after Redis has replied.
    const { rows } = await client.query<DispatchAttempt & { requeue: boolean }>(
      `WITH picked AS (
         SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::int[], $5::timestamptz[],
           $6::timestamptz[], $7::boolean[]) AS candidates(id, run_id, attempt, revision, due, retry_at, requeue)
       ), locked AS MATERIALIZED (
         SELECT m.id, m.priority FROM monitors m JOIN picked ON m.id = picked.id
         WHERE m.status = 'ACTIVE' AND m.revision = picked.revision
         ORDER BY m.id FOR UPDATE OF m SKIP LOCKED
       )
       UPDATE monitor_runs AS r
       SET dispatch_attempt = r.dispatch_attempt + CASE WHEN picked.requeue THEN 1 ELSE 0 END,
           dispatch_after = clock_timestamp() + $8::integer * interval '1 millisecond'
       FROM picked JOIN locked m ON m.id = picked.id
       WHERE r.monitor_id = m.id AND r.run_id = picked.run_id AND r.revision = picked.revision
         AND r.state = 'PENDING' AND r.dispatch_attempt = picked.attempt
         AND r.scheduled_at = picked.due AND r.dispatch_after = picked.retry_at
         AND r.dispatch_after <= COALESCE($10::timestamptz, clock_timestamp())
         AND r.scheduled_at <= COALESCE($10::timestamptz, clock_timestamp())
         AND r.scheduled_at + (${windowMs.replace('$2', '$9')}) * interval '1 millisecond'
           > COALESCE($10::timestamptz, clock_timestamp())
       RETURNING r.monitor_id, r.run_id, r.dispatch_attempt, picked.requeue`,
      [decisions.map(row => row.monitor_id), decisions.map(row => row.run_id), decisions.map(row => row.dispatch_attempt),
        decisions.map(row => row.revision), decisions.map(row => row.scheduled_at), decisions.map(row => row.retry_at),
        decisions.map(row => row.requeue), delay, leaseMs, tickAt],
    );
    const byMonitor = new Map(rows.filter(row => row.requeue).map(row => [row.monitor_id, row]));
    return decisions.flatMap(row => byMonitor.get(row.monitor_id) ?? []);
  });
}

async function publish(queue: DispatchQueue, attempts: DispatchAttempt[]) {
  if (!attempts.length) return;
  await queue.addBulk(attempts.map(({ run_id, dispatch_attempt }) => ({
    name: checksQueueName,
    data: { runId: run_id },
    opts: { jobId: dispatchJobId(run_id, dispatch_attempt) },
  })));
}

export async function dispatchChecks(
  pool: Pool, queue: DispatchQueue, options: DispatchOptions, tickAt?: Date,
) {
  const now = await reconcileRuns(pool, options, tickAt);
  const [paused, counts] = await Promise.all([queue.isPaused(), queue.getJobCounts('waiting', 'active', 'delayed')]);
  if (paused) return;
  const backlog = Object.values(counts).reduce((total, count) => total + count, 0);
  const capacity = Math.min(batchLimit, Math.min(500, options.rate * 2) - backlog);
  if (capacity <= 0) return;

  const { attempts, retries } = await prepareDispatch(pool, capacity, options, now);
  await publish(queue, attempts);
  if (retries.length && capacity > attempts.length) {
    await publish(queue, await retryPending(pool, queue, retries, capacity - attempts.length, options.leaseMs, tickAt));
  }
}
