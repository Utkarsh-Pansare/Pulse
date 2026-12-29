import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ApiError } from '../../middleware/error.js';
import type { IncidentCause, IncidentEvent, OpenIncident } from './transition.js';

export const incidentStates = ['OPEN', 'RESOLVED'] as const;
type IncidentState = typeof incidentStates[number];
type IncidentRow = OpenIncident & {
  monitor_id: string;
  confirmed_at: Date;
  resolved_at: Date | null;
  cause: IncidentCause;
};
type TimelineRow = IncidentRow & {
  event_id: string | null;
  run_id: string | null;
  event_type: IncidentEvent['type'] | null;
  occurred_at: Date | null;
};

// The monitor lock serializes reads and writes of its open incident.
export async function findOpenIncident(client: PoolClient, monitorId: string): Promise<OpenIncident | undefined> {
  const { rows: [incident] } = await client.query<OpenIncident>(
    'SELECT id, first_failure_at, recovery_started_at FROM incidents WHERE monitor_id = $1 AND resolved_at IS NULL',
    [monitorId],
  );
  return incident;
}

export async function recordIncidentEvent(
  client: PoolClient, monitorId: string, runId: string, event: IncidentEvent, now: Date,
) {
  let incidentId: string;
  if (event.type === 'OPENED') {
    incidentId = randomUUID();
    await client.query(
      'INSERT INTO incidents (id, monitor_id, first_failure_at, confirmed_at, cause) VALUES ($1, $2, $3, $4, $5)',
      [incidentId, monitorId, event.firstFailureAt, now, event.cause],
    );
  } else {
    incidentId = event.incidentId;
    await client.query(
      `UPDATE incidents SET
         recovery_started_at = CASE $2::text WHEN 'RECOVERING' THEN $3::timestamptz
           WHEN 'RECOVERY_FAILED' THEN NULL ELSE recovery_started_at END,
         resolved_at = CASE WHEN $2 = 'RESOLVED' THEN $3 ELSE NULL END
       WHERE id = $1`,
      [incidentId, event.type, now],
    );
  }
  await client.query(
    'INSERT INTO incident_events (id, incident_id, run_id, event_type, occurred_at) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), incidentId, runId, event.type, now],
  );
  if (event.type === 'OPENED' || event.type === 'RESOLVED') {
    await client.query(
      `INSERT INTO notifications (id, incident_id, event_type, created_at, next_attempt_at)
       SELECT $1, $2, $3, $4, $4 FROM monitors WHERE id = $5 AND notifications_enabled`,
      [randomUUID(), incidentId, event.type, now, monitorId],
    );
  }
}

function publicIncident(row: IncidentRow) {
  return {
    id: row.id,
    monitorId: row.monitor_id,
    state: row.resolved_at === null ? 'OPEN' : 'RESOLVED',
    firstFailureAt: row.first_failure_at,
    confirmedAt: row.confirmed_at,
    recoveryStartedAt: row.recovery_started_at,
    resolvedAt: row.resolved_at,
    cause: row.cause,
  };
}

export async function listIncidents(pool: Pool, ownerId: string, options: {
  page: number; limit: number; monitorId?: string; state?: IncidentState;
}) {
  const { page, limit, monitorId, state } = options;
  const offset = BigInt(page - 1) * BigInt(limit);
  const { rows } = await pool.query<IncidentRow>(
    `SELECT i.* FROM incidents i JOIN monitors m ON m.id = i.monitor_id
     WHERE m.user_id = $1 AND ($2::uuid IS NULL OR i.monitor_id = $2)
       AND ($3::text IS NULL OR (i.resolved_at IS NULL) = ($3 = 'OPEN'))
     ORDER BY i.confirmed_at DESC, i.id DESC LIMIT $4 OFFSET $5`,
    [ownerId, monitorId, state, limit + 1, offset.toString()],
  );
  return { data: rows.slice(0, limit).map(publicIncident), meta: { page, limit, hasNext: rows.length > limit } };
}

export async function findIncident(pool: Pool, ownerId: string, id: string) {
  const { rows } = await pool.query<TimelineRow>(
    `SELECT i.*, e.id AS event_id, e.run_id, e.event_type, e.occurred_at
     FROM incidents i JOIN monitors m ON m.id = i.monitor_id
     LEFT JOIN incident_events e ON e.incident_id = i.id
     WHERE i.id = $1 AND m.user_id = $2 ORDER BY e.occurred_at, e.id`,
    [id, ownerId],
  );
  if (!rows.length) throw new ApiError(404, 'NOT_FOUND', 'Incident not found.');
  return {
    ...publicIncident(rows[0]),
    events: rows.filter((row) => row.event_id !== null).map((row) => ({
      id: row.event_id, runId: row.run_id, eventType: row.event_type, occurredAt: row.occurred_at,
    })),
  };
}
