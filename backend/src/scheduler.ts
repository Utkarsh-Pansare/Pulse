import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { loadCheckEnvironment } from './config/env.js';
import { createDevelopmentPool } from './db/pool.js';
import { createChecksQueue } from './queues/index.js';
import { dispatchChecks } from './scheduling/dispatch.js';

export function startScheduler(
  pool: Pool,
  config: ReturnType<typeof loadCheckEnvironment>,
  options: { prefix?: string; monitorIds?: string[] } = {},
) {
  let connection: ReturnType<typeof createChecksQueue> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void>;
  let stopping = false;

  async function tick() {
    try {
      connection ??= createChecksQueue(config.redis, options.prefix);
      await dispatchChecks(pool, connection.queue, { ...config, monitorIds: options.monitorIds });
    } catch {
      console.error('A checks scheduler tick failed. Pending work will be reconciled.');
      const failedConnection = connection;
      connection = undefined;
      await failedConnection?.close().catch(() => console.error('Could not close the checks queue.'));
    } finally {
      if (!stopping) timer = setTimeout(runTick, config.tickMs);
    }
  }

  function runTick() {
    current = tick();
  }
  runTick();

  return async () => {
    stopping = true;
    clearTimeout(timer);
    await current;
    await connection?.close();
  };
}

async function main() {
  const config = loadCheckEnvironment('scheduler');
  const pool = await createDevelopmentPool();
  pool.on('error', () => console.error('An idle scheduler database connection failed.'));
  const stop = startScheduler(pool, config);
  console.log('Pulse checks scheduler started.');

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
