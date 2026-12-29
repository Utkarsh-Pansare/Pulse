import type { Pool } from 'pg';
import { withTransaction } from '../../db/pool.js';
import { scheduleObservation } from '../../scheduling/policy.js';
import { findOpenIncident, recordIncidentEvent } from '../incidents/queries.js';
import { transitionIncident } from '../incidents/transition.js';
import type { ProbeResult } from './probe.js';
import { databaseNow, finishGap, isCurrent, lockRunById, type GapReason } from './runs.js';

export async function applyCheck(pool: Pool, runId: string, token: string, result: ProbeResult | GapReason) {
  return withTransaction(pool, async (client) => {
    const run = await lockRunById(client, runId);
    if (!run) return false;
    const { monitor, slot } = run;
    if (slot.state !== 'RUNNING' || slot.execution_token !== token || !slot.lease_until) return false;

    const now = await databaseNow(client);
    if (slot.lease_until <= now) return false;
    const current = isCurrent(monitor, slot);
    if (!current || typeof result === 'string') {
      if (current || slot.kind === 'MANUAL') {
        await finishGap(client, slot, current && typeof result === 'string' ? result : 'INTERRUPTED',
          now, current ? monitor : undefined);
      } else {
        await client.query('DELETE FROM monitor_runs WHERE run_id = $1', [runId]);
      }
      return false;
    }

    const inserted = await client.query(
      `INSERT INTO check_results (run_id, monitor_id, revision, kind, scheduled_at, started_at, finished_at,
                                  duration_ms, outcome, http_status, error_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (run_id) DO NOTHING`,
      [runId, monitor.id, slot.revision, slot.kind, slot.scheduled_at, result.startedAt, result.finishedAt,
        result.durationMs, result.outcome, result.httpStatus, result.errorKind],
    );
    if (inserted.rowCount && slot.kind === 'SCHEDULED') {
      const incident = await findOpenIncident(client, monitor.id);
      const finishedAt = new Date(result.finishedAt);
      const transition = transitionIncident(monitor, incident, result, finishedAt);
      const { health, event, firstFailureAt, confirmFailure } = transition;
      if (event) await recordIncidentEvent(client, monitor.id, runId, event, now);
      const schedule = scheduleObservation({
        mode: monitor.scheduling_mode,
        priority: monitor.priority,
        healthyStreak: monitor.healthy_streak,
        confirmFailure,
        startedAt: new Date(result.startedAt),
        finishedAt,
        outcome: result.outcome,
        incident: event?.type === 'RESOLVED' ? 'RESOLVED' : health === 'DOWN' || health === 'RECOVERING' ? 'OPEN' : 'NONE',
        now,
      });
      await client.query(
        `UPDATE monitors SET last_check_at = $2, next_check_at = $3, updated_at = $4,
           health = $5, healthy_streak = $6, first_failure_at = $7
         WHERE id = $1`,
        [monitor.id, finishedAt, schedule.nextCheckAt, now, health, schedule.healthyStreak, firstFailureAt],
      );
    }
    await client.query('DELETE FROM monitor_runs WHERE run_id = $1', [runId]);
    return Boolean(inserted.rowCount);
  });
}
