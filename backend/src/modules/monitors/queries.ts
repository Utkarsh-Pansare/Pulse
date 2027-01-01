import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { unauthenticated } from '../../middleware/auth.js';
import { ApiError } from '../../middleware/error.js';
import { initialDueAt, type Priority } from '../../scheduling/policy.js';
import { cancelPendingRun } from '../checks/runs.js';
import { findOpenIncident } from '../incidents/queries.js';

export const statuses = ['ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
export const healthStates = ['UNKNOWN', 'HEALTHY', 'DEGRADED', 'SUSPECTED', 'DOWN', 'RECOVERING'] as const;
export const schedulingModes = ['FIXED', 'PRIORITY', 'ADAPTIVE'] as const;

type Status = typeof statuses[number];
type Health = typeof healthStates[number];

export type MonitorSettings = {
  name: string;
  priority: Priority;
  schedulingMode: typeof schedulingModes[number];
  latencyThresholdMs: number;
  notificationsEnabled: boolean;
};

export type MonitorRow = {
  id: string;
  name: string;
  url: string;
  priority: Priority;
  scheduling_mode: MonitorSettings['schedulingMode'];
  latency_threshold_ms: number;
  notifications_enabled: boolean;
  status: Status;
  health: Health;
  last_check_at: Date | null;
  next_check_at: Date | null;
  created_at: Date;
  updated_at: Date;
  has_coverage_gap: boolean;
};

type ListOptions = { page: number; limit: number; status?: Status; health?: Health; priority?: Priority };

export const coverageGapSql = `EXISTS (SELECT 1 FROM check_results c WHERE c.monitor_id = monitors.id
  AND c.kind = 'SCHEDULED' AND c.outcome = 'GAP'
  AND c.finished_at > COALESCE(monitors.last_check_at, '-infinity'))`;

const columns = `id, name, url, priority, scheduling_mode, latency_threshold_ms, notifications_enabled,
                 status, health, last_check_at, next_check_at, created_at, updated_at,
                 ${coverageGapSql} AS has_coverage_gap`;

function freshDueAt(priority: Priority) {
  return initialDueAt(priority, Date.now(), Math.random());
}

export async function createMonitor(pool: Pool, ownerId: string, limit: number, fields: MonitorSettings & { url: string }) {
  return withTransaction(pool, async (client) => {
    // Serialize quota checks even when the account has no monitors yet.
    const owner = await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
    if (!owner.rowCount) {
      throw unauthenticated();
    }
    const { rows: [usage] } = await client.query<{ count: string }>(
      "SELECT count(*) FROM monitors WHERE user_id = $1 AND status <> 'ARCHIVED'",
      [ownerId],
    );
    if (Number(usage.count) >= limit) {
      throw new ApiError(409, 'MONITOR_LIMIT', 'The account has reached its monitor limit.');
    }
    const { rows: [monitor] } = await client.query<MonitorRow>(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms,
                             notifications_enabled, next_check_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${columns}`,
      [randomUUID(), ownerId, fields.name, fields.url, fields.priority, fields.schedulingMode,
        fields.latencyThresholdMs, fields.notificationsEnabled, freshDueAt(fields.priority)],
    );
    return monitor;
  });
}

export async function listMonitors(pool: Pool, ownerId: string, options: ListOptions) {
  const offset = BigInt(options.page - 1) * BigInt(options.limit);
  const { rows } = await pool.query<MonitorRow>(
    `SELECT ${columns} FROM monitors WHERE user_id = $1
       AND (CASE WHEN $2::text IS NULL THEN status <> 'ARCHIVED' ELSE status = $2 END)
       AND ($3::text IS NULL OR health = $3) AND ($4::text IS NULL OR priority = $4)
     ORDER BY updated_at DESC, id DESC LIMIT $5 OFFSET $6`,
    [ownerId, options.status, options.health, options.priority, options.limit + 1, offset.toString()],
  );
  return rows;
}

export async function findMonitor(client: Pool | PoolClient, ownerId: string, id: string, lock = false) {
  const { rows: [monitor] } = await client.query<MonitorRow>(
    `SELECT ${columns} FROM monitors WHERE user_id = $1 AND id = $2${lock ? ' FOR UPDATE' : ''}`,
    [ownerId, id],
  );
  if (!monitor) {
    throw new ApiError(404, 'NOT_FOUND', 'Monitor not found.');
  }
  return monitor;
}

function archivedMonitor() {
  return new ApiError(409, 'INVALID_TRANSITION', 'Archived monitors cannot be changed.');
}

export async function updateMonitor(pool: Pool, ownerId: string, id: string, fields: Partial<MonitorSettings>) {
  return withTransaction(pool, async (client) => {
    const current = await findMonitor(client, ownerId, id, true);
    if (current.status === 'ARCHIVED') {
      throw archivedMonitor();
    }

    const name = fields.name ?? current.name;
    const priority = fields.priority ?? current.priority;
    const schedulingMode = fields.schedulingMode ?? current.scheduling_mode;
    const threshold = fields.latencyThresholdMs ?? current.latency_threshold_ms;
    const notifications = fields.notificationsEnabled ?? current.notifications_enabled;
    const scheduleChanged = priority !== current.priority || schedulingMode !== current.scheduling_mode;
    if (!scheduleChanged && name === current.name && threshold === current.latency_threshold_ms &&
        notifications === current.notifications_enabled) {
      return current;
    }

    const nextCheckAt = scheduleChanged && current.status === 'ACTIVE' ? freshDueAt(priority) : null;
    const { rows: [updated] } = await client.query<MonitorRow>(
      `UPDATE monitors SET name = $3, priority = $4, scheduling_mode = $5, latency_threshold_ms = $6,
         notifications_enabled = $7, next_check_at = COALESCE($8::timestamptz, next_check_at),
         revision = revision + 1, updated_at = clock_timestamp()
       WHERE user_id = $1 AND id = $2 RETURNING ${columns}`,
      [ownerId, id, name, priority, schedulingMode, threshold, notifications, nextCheckAt],
    );
    await cancelPendingRun(client, id);
    return updated;
  });
}

export async function setMonitorStatus(pool: Pool, ownerId: string, id: string, status: Status) {
  return withTransaction(pool, async (client) => {
    const current = await findMonitor(client, ownerId, id, true);
    if (current.status === status) {
      return current;
    }
    if (current.status === 'ARCHIVED') {
      throw archivedMonitor();
    }

    const resuming = status === 'ACTIVE';
    const incident = status === 'PAUSED' ? undefined : await findOpenIncident(client, id);
    if (status === 'ARCHIVED' && incident) {
      throw new ApiError(409, 'OPEN_INCIDENT', 'Resolve the open incident before archiving this monitor.');
    }
    if (resuming && incident?.recovery_started_at) {
      await client.query('UPDATE incidents SET recovery_started_at = NULL WHERE id = $1', [incident.id]);
    }
    const { rows: [updated] } = await client.query<MonitorRow>(
      `UPDATE monitors SET status = $3, next_check_at = $4,
         health = CASE WHEN $5 THEN $6 ELSE health END,
         healthy_streak = CASE WHEN $5 THEN 0 ELSE healthy_streak END,
         first_failure_at = CASE WHEN $5 THEN $7 ELSE first_failure_at END,
         revision = revision + 1, updated_at = clock_timestamp()
       WHERE user_id = $1 AND id = $2 RETURNING ${columns}`,
      [ownerId, id, status, resuming ? freshDueAt(current.priority) : null, resuming,
        incident ? 'DOWN' : 'UNKNOWN', incident?.first_failure_at ?? null],
    );
    await cancelPendingRun(client, id);
    return updated;
  });
}
