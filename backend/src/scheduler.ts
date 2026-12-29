import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { loadCheckEnvironment } from './config/env.js';
import { createDevelopmentPool } from './db/pool.js';
import { dispatchNotifications } from './modules/notifications/delivery.js';
import { createChecksQueue, createNotificationsQueue } from './queues/index.js';
import { dispatchChecks } from './scheduling/dispatch.js';

function startLoop(tick: () => Promise<void>, tickMs: number) {
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void>;
  let stopping = false;

  function runTick() {
    current = tick().finally(() => {
      if (!stopping) timer = setTimeout(runTick, tickMs);
    });
  }
  runTick();

  return async () => {
    stopping = true;
    clearTimeout(timer);
    await current;
  };
}

export function startScheduler(
  pool: Pool,
  config: ReturnType<typeof loadCheckEnvironment>,
  options: { prefix?: string; monitorIds?: string[]; notifications?: boolean } = {},
) {
  let checks: ReturnType<typeof createChecksQueue> | undefined;
  let notifications: ReturnType<typeof createNotificationsQueue> | undefined;
  const stopChecks = startLoop(async () => {
    try {
      checks ??= createChecksQueue(config.redis, options.prefix);
      await dispatchChecks(pool, checks.queue, { ...config, monitorIds: options.monitorIds });
    } catch {
      console.error('A checks scheduler tick failed. Pending work will be reconciled.');
      const failed = checks;
      checks = undefined;
      await failed?.close().catch(() => console.error('Could not close the checks queue.'));
    }
  }, config.tickMs);

  const stopNotifications = (options.notifications ?? options.monitorIds === undefined) ? startLoop(async () => {
    try {
      notifications ??= createNotificationsQueue(config.redis, options.prefix);
      await dispatchNotifications(pool, notifications.queue, options.monitorIds);
    } catch {
      console.error('A notification scheduler tick failed. Pending work will be reconciled.');
      const failed = notifications;
      notifications = undefined;
      await failed?.close().catch(() => console.error('Could not close the notifications queue.'));
    }
  }, config.tickMs) : undefined;

  return async () => {
    await Promise.all([stopChecks(), stopNotifications?.()]);
    await Promise.all([checks?.close(), notifications?.close()]);
  };
}

async function main() {
  const config = loadCheckEnvironment('scheduler');
  const pool = await createDevelopmentPool();
  pool.on('error', () => console.error('An idle scheduler database connection failed.'));
  const stop = startScheduler(pool, config);
  console.log('Pulse scheduler started.');

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await stop();
    } finally {
      await pool.end();
    }
  };
  const onSignal = () => void shutdown().catch(() => {
    console.error('Could not shut down the scheduler cleanly.');
    process.exitCode = 1;
  });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: Error) => {
    console.error(`Could not start the scheduler: ${error.message}`);
    process.exitCode = 1;
  });
}
