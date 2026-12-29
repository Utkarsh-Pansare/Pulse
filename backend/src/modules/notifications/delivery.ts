import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { dispatchJobId, notificationsQueueName, type NotificationsQueue } from '../../queues/index.js';

const batchLimit = 50;
const maxAttempts = 3;
export const notificationLeaseMs = 20_000;

export type NotificationClaim = {
  id: string;
  incident_id: string;
  event_type: 'OPENED' | 'RESOLVED';
  attempts: number;
  claim_token: string;
  recipient: string;
  monitor_name: string;
  event_at: Date;
};

export type DeliveryFailure = {
  category: 'TIMEOUT' | 'CONNECTION' | 'SMTP_TEMPORARY' | 'SMTP_PERMANENT' | 'DELIVERY_ERROR';
  transient: boolean;
};

export function retryDelayMs(attempt: number) {
  return attempt >= 1 && attempt < maxAttempts ? 5000 * 2 ** (attempt - 1) : null;
}

async function recoverExpired(pool: Pool, monitorIds?: string[]) {
  await pool.query(
    `WITH expired AS (
       SELECT n.id FROM notifications n JOIN incidents i ON i.id = n.incident_id
       WHERE n.state = 'SENDING' AND n.lease_until <= statement_timestamp()
         AND ($1::uuid[] IS NULL OR i.monitor_id = ANY($1))
       ORDER BY n.lease_until, n.id LIMIT $2 FOR UPDATE OF n SKIP LOCKED
     )
     UPDATE notifications n SET state = CASE WHEN n.attempts < $3 THEN 'PENDING' ELSE 'FAILED' END,
       next_attempt_at = CASE WHEN n.attempts < $3 THEN n.lease_until +
         (CASE WHEN n.attempts = 1 THEN $4::integer ELSE $5::integer END) * interval '1 millisecond' END,
       claim_token = NULL, lease_until = NULL, last_error = 'LEASE_EXPIRED'
     FROM expired WHERE n.id = expired.id`,
    [monitorIds, batchLimit, maxAttempts, retryDelayMs(1), retryDelayMs(2)],
  );
}

export async function dispatchNotifications(pool: Pool, queue: NotificationsQueue, monitorIds?: string[]) {
  await recoverExpired(pool, monitorIds);
  const { rows } = await pool.query<{ id: string; attempts: number }>(
    `SELECT n.id, n.attempts FROM notifications n JOIN incidents i ON i.id = n.incident_id
     WHERE n.state = 'PENDING' AND n.next_attempt_at <= statement_timestamp() AND n.attempts < $3
       AND ($1::uuid[] IS NULL OR i.monitor_id = ANY($1))
     ORDER BY n.next_attempt_at, n.id LIMIT $2`,
    [monitorIds, batchLimit, maxAttempts],
  );
  if (!rows.length) return;
  const jobs = await queue.addBulk(rows.map(({ id, attempts }) => ({
    name: notificationsQueueName, data: { notificationId: id }, opts: { jobId: dispatchJobId(id, attempts + 1) },
  })));
  // A retained terminal job can share the ID of a still-due PostgreSQL attempt.
  await Promise.all(jobs.map(async (job) => {
    const state = await job.getState();
    if (state === 'completed' || state === 'failed') {
      await job.retry(state, { resetAttemptsMade: true, resetAttemptsStarted: true });
    }
  }));
}

export async function claimNotification(pool: Pool, id: string, attempt: number) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > maxAttempts) return;
  const { rows: [claim] } = await pool.query<NotificationClaim>(
    `UPDATE notifications n SET state = 'SENDING', attempts = n.attempts + 1, next_attempt_at = NULL,
       claim_token = $3, lease_until = clock_timestamp() + $4 * interval '1 millisecond'
     FROM incidents i JOIN monitors m ON m.id = i.monitor_id JOIN users u ON u.id = m.user_id
     WHERE n.id = $1 AND n.incident_id = i.id AND n.state = 'PENDING'
       AND n.attempts = $2 AND n.next_attempt_at <= clock_timestamp()
     RETURNING n.id, n.incident_id, n.event_type, n.attempts, n.claim_token,
       u.email AS recipient, m.name AS monitor_name,
       CASE n.event_type WHEN 'OPENED' THEN i.confirmed_at ELSE i.resolved_at END AS event_at`,
    [id, attempt - 1, randomUUID(), notificationLeaseMs],
  );
  return claim;
}

export async function finalizeNotification(pool: Pool, claim: NotificationClaim, failure?: DeliveryFailure) {
  const delay = failure?.transient ? retryDelayMs(claim.attempts) : null;
  const state = failure ? (delay === null ? 'FAILED' : 'PENDING') : 'SENT';
  const { rowCount } = await pool.query(
    `UPDATE notifications SET state = $3, claim_token = NULL, lease_until = NULL, last_error = $4,
       next_attempt_at = clock_timestamp() + $5::integer * interval '1 millisecond',
       sent_at = CASE WHEN $3 = 'SENT' THEN clock_timestamp() END
     WHERE id = $1 AND claim_token = $2 AND state = 'SENDING' AND lease_until > clock_timestamp()`,
    [claim.id, claim.claim_token, state, failure?.category ?? null, delay],
  );
  return rowCount === 1;
}
