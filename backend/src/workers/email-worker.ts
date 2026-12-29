import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker, type Job } from 'bullmq';
import type { Pool } from 'pg';
import { loadEmailWorkerEnvironment } from '../config/env.js';
import { createDevelopmentPool } from '../db/pool.js';
import { claimNotification, finalizeNotification, notificationLeaseMs, type DeliveryFailure } from '../modules/notifications/delivery.js';
import { classifyDeliveryFailure, createMailSender, mailDeadlineMs, type SendNotification } from '../modules/notifications/mail.js';
import { checksConnection, checksPrefix, notificationsQueueName, readDispatchAttempt, type NotificationJob } from '../queues/index.js';

export async function processEmailJob(
  pool: Pool, job: Pick<Job<NotificationJob>, 'id' | 'data'>, send: SendNotification,
) {
  const id = job.data?.notificationId;
  if (typeof id !== 'string') return;
  const attempt = readDispatchAttempt(id, job.id);
  if (!attempt) return;

  const started = performance.now();
  const claim = await claimNotification(pool, id, attempt);
  if (!claim) return;
  const remaining = notificationLeaseMs - (performance.now() - started);
  if (remaining <= 0) return;

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.min(mailDeadlineMs, remaining));
  let failure: DeliveryFailure | undefined;
  try {
    await send(claim, deadline.signal);
  } catch (error) {
    failure = classifyDeliveryFailure(error);
  } finally {
    clearTimeout(timer);
  }
  await finalizeNotification(pool, claim, failure);
}

export function startEmailWorker(
  pool: Pool, config: ReturnType<typeof loadEmailWorkerEnvironment>, prefix = checksPrefix,
) {
  const send = createMailSender(config.mail);
  const worker = new Worker<NotificationJob>(notificationsQueueName, (job) => processEmailJob(pool, job, send), {
    prefix, connection: checksConnection(config.redis, true), concurrency: 2,
  });
  worker.on('error', () => console.error('The notification worker queue connection failed.'));
  worker.on('failed', () => console.error('A notification job failed. Durable work will be reconciled.'));
  return {
    worker,
    async close() {
      const timer = setTimeout(() => {
        void worker.disconnect().catch(() => console.error('Could not disconnect the notification worker.'));
      }, notificationLeaseMs);
      try {
        await worker.close();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function main() {
  const config = loadEmailWorkerEnvironment();
  const pool = await createDevelopmentPool();
  pool.on('error', () => console.error('An idle email worker database connection failed.'));
  const runner = startEmailWorker(pool, config);
  console.log('Pulse local email worker started.');

  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await runner.close();
    } finally {
      await pool.end();
    }
  }
  const onSignal = () => void shutdown().catch(() => {
    console.error('Could not shut down the email worker cleanly.');
    process.exitCode = 1;
  });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: Error) => {
    console.error(`Could not start the email worker: ${error.message}`);
    process.exitCode = 1;
  });
}
