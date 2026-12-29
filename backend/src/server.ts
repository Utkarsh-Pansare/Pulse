import { createApp } from './app.js';
import { loadApiEnvironment } from './config/env.js';
import { createDevelopmentPool } from './db/pool.js';

const { port, auth, monitors, manualCheckLimit } = loadApiEnvironment();
let poolPromise: ReturnType<typeof createDevelopmentPool> | undefined;

async function getPool() {
  poolPromise ??= createDevelopmentPool().then((pool) => {
    pool.on('error', () => console.error('An idle database connection failed.'));
    return pool;
  }).catch((error) => {
    poolPromise = undefined;
    throw error;
  });
  return poolPromise;
}

const host = auth.secure ? undefined : '127.0.0.1';
const app = createApp({ getPool, auth, monitors, manualCheckLimit });
const server = app.listen({ port, host }, (error) => {
  if (error) {
    console.error(`Could not start the API on port ${port}.`);
    process.exitCode = 1;
    return;
  }

  console.log(`Pulse API listening on port ${port}`);
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  app.closeEventStreams();
  server.close(async (error) => {
    try {
      const pool = await poolPromise;
      await pool?.end();
      if (error) {
        throw error;
      }
    } catch {
      console.error('Could not shut down the API cleanly.');
      process.exitCode = 1;
    }
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
