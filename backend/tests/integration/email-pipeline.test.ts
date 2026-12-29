import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'bullmq';
import type { Pool } from 'pg';
import { SMTPServer } from 'smtp-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSimulatorServer } from '../../../simulator/src/server.js';
import { loadCheckEnvironment, validateMailEnvironment, validateMonitorEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { applyCheck } from '../../src/modules/checks/apply.js';
import { dispatchNotifications } from '../../src/modules/notifications/delivery.js';
import {
  checksConnection, checksQueueName, createChecksQueue, createNotificationsQueue, dispatchJobId, notificationsQueueName,
  type NotificationJob,
} from '../../src/queues/index.js';
import { startScheduler } from '../../src/scheduler.js';
import { startCheckWorker } from '../../src/workers/check-worker.js';
import { startEmailWorker } from '../../src/workers/email-worker.js';

const timeout = 45_000;
type QueueConnection = ReturnType<typeof createChecksQueue> | ReturnType<typeof createNotificationsQueue>;
type Delivery = { recipient: string; message: string; response: number };

async function eventually<T>(label: string, read: () => T | undefined | Promise<T | undefined>, windowMs = 14_000): Promise<T> {
  const deadline = performance.now() + windowMs;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  } while (performance.now() < deadline);
  throw new Error(`Timed out waiting for ${label}.`);
}

describe('notification pipeline with isolated Redis and a loopback SMTP capture', () => {
  const owners = Array.from({ length: 6 }, () => randomUUID());
  const prefix = `pulse-email-pipeline-${randomUUID()}`;
  const duplicatePrefix = `${prefix}-duplicate`;
  const queues: Array<{ connection: QueueConnection; prefix: string; name: string }> = [];
  const closers: Array<() => Promise<void>> = [];
  const captures: Delivery[] = [];
  const nextReplies = new Map<string, number[]>();
  const heldSessions = new Set<string>();
  const stalledRecipient = `${owners[5]}@example.test`;
  const simulator = createSimulatorServer(42, () => {});
  const inbox = new SMTPServer({
    authOptional: true, disabledCommands: ['AUTH', 'STARTTLS'], disableReverseLookup: true, size: 65_536,
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.once('error', callback);
      stream.once('end', () => {
        const recipient = session.envelope.rcptTo[0].address;
        if (recipient === stalledRecipient) {
          heldSessions.add(session.id);
          return;
        }
        const response = nextReplies.get(recipient)?.shift() ?? 250;
        captures.push({ recipient, response, message: Buffer.concat(chunks).toString() });
        if (response !== 250) {
          callback(Object.assign(new Error('Local SMTP fixture rejection'), { responseCode: response }));
        } else {
          callback(null, 'Captured locally');
        }
      });
    },
    onClose(session, callback) {
      heldSessions.delete(session.id);
      callback();
    },
  });

  let pool: Pool;
  let origin: string;
  let config: ReturnType<typeof loadCheckEnvironment>;
  let mail: ReturnType<typeof validateMailEnvironment>;
  let producer: ReturnType<typeof createNotificationsQueue>;
  let duplicate: ReturnType<typeof createNotificationsQueue>;
  let stopScheduler: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    config = { ...loadCheckEnvironment('pipeline'), tickMs: 150, concurrency: 1, leaseMs: 10_000 };
    producer = createNotificationsQueue(config.redis, prefix);
    duplicate = createNotificationsQueue(config.redis, duplicatePrefix);
    queues.push(
      { connection: producer, prefix, name: notificationsQueueName },
      { connection: duplicate, prefix: duplicatePrefix, name: notificationsQueueName },
    );
    await Promise.all([producer.queue.waitUntilReady(), duplicate.queue.waitUntilReady()]);
    expect(await producer.client.ping()).toBe('PONG');
    expect(config.redis.db).toBe(1);

    pool = await createTestPool();
    await pool.query(
      `INSERT INTO users (id, name, email, password_hash)
       SELECT id, 'SMTP pipeline fixture', id::text || '@example.test', 'fixture' FROM unnest($1::uuid[]) AS fixture(id)`,
      [owners],
    );
    await new Promise<void>((resolve, reject) => {
      inbox.once('error', reject);
      inbox.listen(0, '127.0.0.1', () => {
        inbox.off('error', reject);
        resolve();
      });
    });
    mail = validateMailEnvironment({ SMTP_HOST: '127.0.0.1', SMTP_PORT: String((inbox.server.address() as AddressInfo).port) });
    simulator.listen(0, '127.0.0.1');
    await once(simulator, 'listening');
    origin = `http://127.0.0.1:${(simulator.address() as AddressInfo).port}`;
  }, timeout);

  afterEach(async () => {
    const stop = stopScheduler;
    stopScheduler = undefined;
    try {
      await stop?.();
    } finally {
      await Promise.all(closers.splice(0).map((close) => close()));
    }
  }, timeout);

  afterAll(async () => {
    await Promise.all([
      (async () => {
        if (!pool) return;
        try {
          for (const table of ['notifications', 'incident_events']) {
            await pool.query(
              `DELETE FROM ${table} WHERE incident_id IN (
                 SELECT i.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.user_id = ANY($1::uuid[])
               )`, [owners],
            );
          }
          for (const table of ['incidents', 'check_results', 'monitor_runs']) {
            await pool.query(`DELETE FROM ${table} WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = ANY($1::uuid[]))`, [owners]);
          }
          await pool.query('DELETE FROM monitors WHERE user_id = ANY($1::uuid[])', [owners]);
          await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [owners]);
        } finally {
          await pool.end();
        }
      })(),
      ...queues.map(async ({ connection, name, prefix: namespace }) => {
        try {
          await connection.queue.obliterate({ force: true });
          let cursor = '0';
          do {
            const [next, keys] = await connection.client.scan(cursor, 'MATCH', `${namespace}:${name}:*`, 'COUNT', 100);
            expect(keys).toEqual([]);
            cursor = next;
          } while (cursor !== '0');
        } finally {
          await connection.close();
        }
      }),
      inbox.server.listening ? new Promise<void>((resolve) => inbox.close(() => resolve())) : Promise.resolve(),
      simulator.listening ? new Promise<void>((resolve, reject) => {
        simulator.close((error) => error ? reject(error) : resolve());
      }) : Promise.resolve(),
    ]);
  }, timeout);

  async function monitor(owner: string, enabled = true) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms,
                             next_check_at, notifications_enabled)
       VALUES ($1, $2, 'SMTP pipeline fixture', $3, 'STANDARD', 'ADAPTIVE', 500, now() + interval '1 hour', $4)`,
      [id, owner, origin + '/healthy', enabled],
    );
    return id;
  }

  async function observations(monitorId: string) {
    for (const outcome of ['FAILED', 'FAILED', 'HEALTHY', 'HEALTHY'] as const) {
      const runId = randomUUID();
      const token = randomUUID();
      await pool.query(
        `INSERT INTO monitor_runs (monitor_id, run_id, revision, kind, scheduled_at, state, execution_token, started_at, lease_until)
         VALUES ($1, $2, 1, 'SCHEDULED', now(), 'RUNNING', $3, now(), now() + interval '20 seconds')`,
        [monitorId, runId, token],
      );
      const finishedAt = new Date();
      expect(await applyCheck(pool, runId, token, {
        outcome, startedAt: new Date(finishedAt.getTime() - 20).toISOString(), finishedAt: finishedAt.toISOString(),
        durationMs: 20, httpStatus: outcome === 'FAILED' ? 503 : 200, errorKind: outcome === 'FAILED' ? 'HTTP_STATUS' : null,
      })).toBe(true);
    }
  }

  async function pending(account: string) {
    const monitorId = await monitor(account);
    const id = randomUUID();
    await pool.query(
      `WITH incident AS (
         INSERT INTO incidents (id, monitor_id, first_failure_at, confirmed_at, cause)
         VALUES ($1, $2, now(), now(), 'TIMEOUT') RETURNING id
       )
       INSERT INTO notifications (id, incident_id, event_type) SELECT $3, id, 'OPENED' FROM incident`,
      [randomUUID(), monitorId, id],
    );
    return { id, monitorId };
  }

  async function notificationState(id: string, state: string, attempts: number) {
    return eventually(`notification ${state} at its expected attempt`, async () => {
      const { rows: [row] } = await pool.query(
        'SELECT state, attempts, last_error, next_attempt_at, sent_at FROM notifications WHERE id = $1', [id],
      );
      return row?.state === state && row.attempts === attempts ? row : undefined;
    });
  }

  async function notifications(monitorId: string) {
    const { rows } = await pool.query<{ id: string; incident_id: string; event_type: string }>(
      `SELECT n.id, n.incident_id, n.event_type FROM notifications n JOIN incidents i ON i.id = n.incident_id
       WHERE i.monitor_id = $1 ORDER BY n.created_at, n.id`, [monitorId],
    );
    return rows;
  }

  async function startEmail(namespace = prefix) {
    const runner = startEmailWorker(pool, { redis: config.redis, mail }, namespace);
    closers.push(() => runner.close());
    await runner.worker.waitUntilReady();
  }

  async function retainTerminal(id: string, state: 'completed' | 'failed') {
    const stub = new Worker<NotificationJob>(notificationsQueueName, async () => {
      if (state === 'failed') throw new Error('Intentional test job failure before claim');
    }, { prefix, connection: checksConnection(config.redis, true) });
    try {
      await stub.waitUntilReady();
      const job = await producer.queue.add(notificationsQueueName, { notificationId: id }, {
        jobId: dispatchJobId(id, 1), removeOnComplete: false, removeOnFail: false,
      });
      await eventually('retained terminal job', async () => await job.getState() === state ? true : undefined);
    } finally {
      await stub.close();
    }
  }

  it('captures exactly the opening and resolution while disabled alerts and replay send nothing extra', async () => {
    const [enabled, disabled] = await Promise.all([monitor(owners[0]), monitor(owners[1], false)]);
    await Promise.all([observations(enabled), observations(disabled)]);
    const [opened, resolved] = await notifications(enabled);
    expect([opened.event_type, resolved.event_type]).toEqual(['OPENED', 'RESOLVED']);
    expect(await notifications(disabled)).toEqual([]);
    await retainTerminal(opened.id, 'completed');
    await startEmail();
    await dispatchNotifications(pool, producer.queue, [enabled, disabled]);
    await Promise.all([notificationState(opened.id, 'SENT', 1), notificationState(resolved.id, 'SENT', 1)]);

    await startEmail(duplicatePrefix);
    const jobId = dispatchJobId(opened.id, 1);
    await duplicate.queue.add(notificationsQueueName, { notificationId: opened.id }, { jobId });
    await eventually('replayed notification acknowledgement', async () => await duplicate.queue.getJob(jobId) ? undefined : true);

    expect(captures).toHaveLength(2);
    for (const row of [opened, resolved]) {
      const verb = row.event_type === 'OPENED' ? 'opened' : 'resolved';
      const matches = captures.filter(({ message }) => message.includes(`Message-ID: <${row.id}@pulse.example.test>`));
      expect(matches).toHaveLength(1);
      const [capture] = matches;
      expect(capture).toMatchObject({ recipient: `${owners[0]}@example.test`, response: 250 });
      expect(capture.message).toContain(`Subject: Pulse incident ${verb}`);
      expect(capture.message).toContain('Monitor: SMTP pipeline fixture');
      expect(capture.message).toContain(`Incident: ${row.incident_id}`);
      expect(capture.message).toMatch(/Time \(UTC\): .*Z/);
      expect(capture.message).not.toContain(origin);
    }
  }, timeout);

  it('retries temporary SMTP rejection, fails permanent and exhausted work, and recovers a retained failure', async () => {
    const [retry, permanent, exhausted] = await Promise.all(owners.slice(2, 5).map(pending));
    nextReplies.set(`${owners[2]}@example.test`, [451]);
    nextReplies.set(`${owners[3]}@example.test`, [550]);
    nextReplies.set(`${owners[4]}@example.test`, [451, 451, 451]);
    await retainTerminal(permanent.id, 'failed');
    await startEmail();
    await dispatchNotifications(pool, producer.queue, [retry.monitorId, permanent.monitorId, exhausted.monitorId]);
    const responses = await Promise.all([
      notificationState(retry.id, 'PENDING', 1), notificationState(permanent.id, 'FAILED', 1),
      notificationState(exhausted.id, 'PENDING', 1),
    ]);
    expect(responses.map((row) => row.last_error)).toEqual(['SMTP_TEMPORARY', 'SMTP_PERMANENT', 'SMTP_TEMPORARY']);

    await pool.query('UPDATE notifications SET next_attempt_at = clock_timestamp() WHERE id = ANY($1::uuid[])', [[retry.id, exhausted.id]]);
    await dispatchNotifications(pool, producer.queue, [retry.monitorId, exhausted.monitorId]);
    await Promise.all([notificationState(retry.id, 'SENT', 2), notificationState(exhausted.id, 'PENDING', 2)]);
    await pool.query('UPDATE notifications SET next_attempt_at = clock_timestamp() WHERE id = $1', [exhausted.id]);
    await dispatchNotifications(pool, producer.queue, [exhausted.monitorId]);
    expect(await notificationState(exhausted.id, 'FAILED', 3)).toMatchObject({ next_attempt_at: null, last_error: 'SMTP_TEMPORARY' });

    const forOwner = (index: number) => captures.filter((entry) => entry.recipient === `${owners[index]}@example.test`);
    expect(forOwner(2).map((entry) => entry.response)).toEqual([451, 250]);
    expect(forOwner(2).every((entry) => entry.message.includes(`Message-ID: <${retry.id}@pulse.example.test>`))).toBe(true);
    expect(forOwner(3).map((entry) => entry.response)).toEqual([550]);
    expect(forOwner(4).map((entry) => entry.response)).toEqual([451, 451, 451]);
  }, timeout);

  it('keeps checks running while stalled SMTP is cancelled by the delivery deadline', async () => {
    const stalled = await pending(owners[5]);
    const healthy = await monitor(owners[0], false);
    const checks = createChecksQueue(config.redis, prefix);
    queues.push({ connection: checks, name: checksQueueName, prefix });
    await checks.queue.waitUntilReady();
    const checkWorker = startCheckWorker(pool, {
      ...config, monitors: validateMonitorEnvironment({ NODE_ENV: 'test', SIMULATOR_ORIGIN: origin }),
    }, prefix);
    closers.push(() => checkWorker.close());
    await Promise.all([checkWorker.worker.waitUntilReady(), startEmail()]);
    stopScheduler = startScheduler(pool, config, { prefix, monitorIds: [healthy, stalled.monitorId], notifications: true });
    await eventually('SMTP server withholding its response', () => heldSessions.size ? true : undefined);
    await pool.query('UPDATE monitors SET next_check_at = clock_timestamp() WHERE id = $1', [healthy]);
    const observed = await eventually('scheduled check during unavailable SMTP', async () => {
      const { rows: [result] } = await pool.query(
        'SELECT outcome, finished_at FROM check_results WHERE monitor_id = $1', [healthy],
      );
      return result;
    });
    await stopScheduler();
    stopScheduler = undefined;
    const timedOut = await notificationState(stalled.id, 'PENDING', 1);
    expect(observed.outcome).toBe('HEALTHY');
    expect(observed.finished_at.getTime()).toBeLessThan(timedOut.next_attempt_at.getTime() - 5000);
    expect(timedOut).toMatchObject({ last_error: 'TIMEOUT', sent_at: null });
    await eventually('aborted SMTP socket to close', () => !heldSessions.size ? true : undefined);
    expect(captures.filter((entry) => entry.recipient === stalledRecipient)).toEqual([]);
  }, timeout);
});
