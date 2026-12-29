import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker, type Job } from 'bullmq';
import type { Pool } from 'pg';
import { loadCheckWorkerEnvironment, type MonitorConfig } from '../config/env.js';
import { createDevelopmentPool } from '../db/pool.js';
import { applyCheck } from '../modules/checks/apply.js';
import { probeOnce, ProbeError, type ProbeResult } from '../modules/checks/probe.js';
import { claimRun, type GapReason } from '../modules/checks/runs.js';
import { checksConnection, checksPrefix, checksQueueName, readDispatchAttempt, type CheckJob } from '../queues/index.js';

export async function processCheckJob(
  pool: Pool, job: Pick<Job<CheckJob>, 'id' | 'data'>, leaseMs: number, policy: MonitorConfig, shutdown: AbortSignal,
) {
  const runId = job.data?.runId;
  if (typeof runId !== 'string') return;
  const attempt = readDispatchAttempt(runId, job.id);
  if (!attempt) return;

  const claimingAt = performance.now();
  const claim = await claimRun(pool, runId, attempt, leaseMs);
  if (!claim) return;

  const expiry = new AbortController();
  const remaining = leaseMs - (performance.now() - claimingAt);
  if (remaining <= 0) expiry.abort();
  const timer = setTimeout(() => expiry.abort(), Math.max(0, remaining));
  const signal = AbortSignal.any([shutdown, expiry.signal]);
  let result: ProbeResult | GapReason;
  try {
    result = await probeOnce(claim.monitor.url, claim.monitor.latency_threshold_ms, policy, signal);
  } catch (error) {
    if (!(error instanceof ProbeError)) throw error;
    result = error.code === 'TARGET_NOT_ALLOWED' ? 'MISSED' : 'INTERRUPTED';
    if (error.code === 'TARGET_NOT_ALLOWED' && claim.kind === 'MANUAL') result = 'INTERRUPTED';
  } finally {
    clearTimeout(timer);
  }
  await applyCheck(pool, runId, claim.token, result);
}

export function startCheckWorker(
  pool: Pool, config: ReturnType<typeof loadCheckWorkerEnvironment>, prefix = checksPrefix,
) {
  const shutdown = new AbortController();
  const worker = new Worker<CheckJob>(
    checksQueueName,
    (job) => processCheckJob(pool, job, config.leaseMs, config.monitors, shutdown.signal),
    {
      prefix,
      connection: checksConnection(config.redis, true),
      concurrency: config.concurrency,
      limiter: { max: config.rate, duration: 1000 },
    },
  );
  worker.on('error', () => console.error('The checks worker queue connection failed.'));
  worker.on('failed', () => console.error('A check job failed before acknowledgement. Reserved work will be reconciled.'));

  return {
    worker,
    async close() {
      const closing = worker.close();
      shutdown.abort();
      const timer = setTimeout(() => {
        void worker.disconnect().catch(() => console.error('Could not disconnect the checks worker.'));
      }, config.leaseMs);
      try {
        await closing;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function main() {
  const config = loadCheckWorkerEnvironment();
  const pool = await createDevelopmentPool();
  pool.on('error', () => console.error('An idle worker database connection failed.'));
  const runner = startCheckWorker(pool, config);
  console.log('Pulse checks worker started.');

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await runner.close();
    } finally {
      await pool.end();
    }
  };
  const onSignal = () => void shutdown().catch(() => {
    console.error('Could not shut down the checks worker cleanly.');
    process.exitCode = 1;
  });
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: Error) => {
    console.error(`Could not start the checks worker: ${error.message}`);
    process.exitCode = 1;
  });
}
