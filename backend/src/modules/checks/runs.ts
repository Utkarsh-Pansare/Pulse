import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { ApiError } from '../../middleware/error.js';
import { nextFixedDueAt, normalIntervalMs, type Priority, type SchedulingMode } from '../../scheduling/policy.js';

export type RunKind = 'SCHEDULED' | 'MANUAL';
export type GapReason = 'MISSED' | 'WORKER_LOST' | 'INTERRUPTED';

export type RunSlot = {
  monitor_id: string;
  run_id: string;
  revision: number;
  kind: RunKind;
  scheduled_at: Date;
  state: 'PENDING' | 'RUNNING';
  dispatch_attempt: number;
  execution_token: string | null;
  started_at: Date | null;
  lease_until: Date | null;
};

export type RunMonitor = {
  id: string;
  revision: number;
  status: 'ACTIVE' | 'PAUSED' | 'ARCHIVED';
  priority: Priority;
  scheduling_mode: SchedulingMode;
  health: string;
  healthy_streak: number;
  first_failure_at: Date | null;
  url: string;
  latency_threshold_ms: number;
};

export function isCurrent(monitor: RunMonitor, slot: RunSlot) {
  return monitor.status === 'ACTIVE' && monitor.revision === slot.revision;
}

export async function databaseNow(client: PoolClient) {
  const { rows: [row] } = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return row.now;
}

export async function lockRunById(client: PoolClient, runId: string) {
  const { rows: [monitor] } = await client.query<RunMonitor>(
    'SELECT * FROM monitors WHERE id = (SELECT monitor_id FROM monitor_runs WHERE run_id = $1) FOR UPDATE',
    [runId],
  );
  if (!monitor) return;
  const { rows: [slot] } = await client.query<RunSlot>(
    'SELECT * FROM monitor_runs WHERE monitor_id = $1 AND run_id = $2 FOR UPDATE', [monitor.id, runId],
  );
  if (slot) return { monitor, slot };
}

export async function reserveManual(pool: Pool, ownerId: string, monitorId: string, takePermit: () => void) {
  return withTransaction(pool, async (client) => {
    const { rows: [monitor] } = await client.query<RunMonitor>(
      'SELECT id, status, revision FROM monitors WHERE id = $1 AND user_id = $2 FOR UPDATE', [monitorId, ownerId],
    );
    if (!monitor) throw new ApiError(404, 'NOT_FOUND', 'Monitor not found.');
    if (monitor.status !== 'ACTIVE') {
      throw new ApiError(409, 'INVALID_TRANSITION', 'Only active monitors can be checked.');
    }
    const occupied = await client.query('SELECT 1 FROM monitor_runs WHERE monitor_id = $1 FOR UPDATE', [monitorId]);
    if (occupied.rowCount) throw new ApiError(409, 'MONITOR_BUSY', 'This monitor already has a reserved check.');
    takePermit();
    const { rows: [slot] } = await client.query<RunSlot>(
      `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, dispatch_after)
       VALUES ($1, $2, $3, 'MANUAL', clock_timestamp(), clock_timestamp()) RETURNING *`,
      [monitorId, randomUUID(), monitor.revision],
    );
    return slot;
  });
}

export async function claimRun(pool: Pool, runId: string, attempt: number, leaseMs: number) {
  return withTransaction(pool, async (client) => {
    const run = await lockRunById(client, runId);
    if (!run) return;
    const { monitor, slot } = run;
    if (!isCurrent(monitor, slot) || slot.state !== 'PENDING' || slot.dispatch_attempt !== attempt || attempt < 1) return;

    const token = randomUUID();
    const { rowCount } = await client.query(
      `WITH timing AS (SELECT clock_timestamp() AS started)
       UPDATE monitor_runs SET state = 'RUNNING', execution_token = $2,
         started_at = started, lease_until = started + $3 * interval '1 millisecond'
       FROM timing WHERE run_id = $1 AND scheduled_at + $4 * interval '1 millisecond' > started`,
      [runId, token, leaseMs, slot.kind === 'MANUAL' ? leaseMs : normalIntervalMs[monitor.priority]],
    );
    if (rowCount) return { monitor, token, kind: slot.kind };
  });
}

// Call with the monitor and any existing slot locked. A gap preserves previous evidence about endpoint health.
export async function finishGap(
  client: PoolClient, slot: Pick<RunSlot, 'run_id' | 'monitor_id' | 'revision' | 'kind' | 'scheduled_at' | 'started_at'>,
  reason: GapReason, now: Date, currentMonitor?: RunMonitor,
) {
  const inserted = await client.query(
    `INSERT INTO check_results (run_id, monitor_id, revision, kind, scheduled_at, started_at, finished_at, outcome, error_kind)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'GAP', $8) ON CONFLICT (run_id) DO NOTHING`,
    [slot.run_id, slot.monitor_id, slot.revision, slot.kind, slot.scheduled_at, slot.started_at, now, reason],
  );
  if (inserted.rowCount && currentMonitor && slot.kind === 'SCHEDULED') {
    await client.query('UPDATE monitors SET next_check_at = $2, updated_at = $3 WHERE id = $1',
      [slot.monitor_id, nextFixedDueAt(currentMonitor.priority, slot.scheduled_at, now), now]);
  }
  await client.query('DELETE FROM monitor_runs WHERE run_id = $1', [slot.run_id]);
}

export async function cancelPendingRun(client: PoolClient, monitorId: string) {
  const { rows: [slot] } = await client.query<RunSlot>(
    "SELECT * FROM monitor_runs WHERE monitor_id = $1 AND state = 'PENDING' FOR UPDATE", [monitorId],
  );
  if (!slot) return;
  if (slot.kind === 'MANUAL') {
    await finishGap(client, slot, 'INTERRUPTED', await databaseNow(client));
  } else {
    await client.query('DELETE FROM monitor_runs WHERE run_id = $1', [slot.run_id]);
  }
}

