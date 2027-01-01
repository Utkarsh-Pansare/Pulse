import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { Redis } from 'ioredis';
import { createSimulatorServer } from '../../simulator/src/server.js';
import { loadCheckEnvironment, validateMonitorEnvironment } from '../src/config/env.js';
import { createTestPool } from '../src/db/pool.js';
import { checksConnection, createChecksQueue, type RedisTarget } from '../src/queues/index.js';
import { startScheduler } from '../src/scheduler.js';
import { startCheckWorker } from '../src/workers/check-worker.js';
import { requireOffline, toolchain, type SmokeReport, type SmokeRun } from './metrics.js';
import { countFixtures, countKeys, removeFixtures } from './fixture.js';
import { buildWorkload, modes, smokeConfig, smokeSubset } from './workload.js';

class SmokeIssue extends Error {}

function safeError(stage: string, error: unknown) {
  if (error instanceof SmokeIssue) return error.message;
  const message = error instanceof Error ? error.message : '';
  if (/^Could not connect to and verify pulse_test(?: \([A-Z0-9_]{1,30}\))?\.$/.test(message)) return message;
  if (/^TEST_REDIS_URL must (?:use a separate loopback Redis database 1|be a Redis URL with an optional numeric database)\.$/.test(message)) return message;
  if (/^(?:DATABASE_URL and TEST_DATABASE_URL must use different Neon endpoints|Neon connections require TLS certificate verification)\.$/.test(message)) return message;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return `${stage} failed${code && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ''}.`;
}

async function within<T>(promise: Promise<T>, ms: number, message: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmokeIssue(message)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function runSmoke(signal: AbortSignal) {
  const isolation: NonNullable<SmokeReport['isolation']> = {
    database: 'pulse_test', redisDb: 1, beforeDb: null, afterDb: null, beforeKeys: null, afterKeys: null,
  };
  const report: SmokeReport = { status: 'failed', config: smokeConfig, runs: [], isolation, toolchain: toolchain() };
  const targets = smokeSubset(buildWorkload(smokeConfig.seed));
  const owner = randomUUID();
  const prefix = `pulse-phase11a-${randomUUID()}`;
  const simulator = createSimulatorServer(smokeConfig.seed, () => {});
  let requests = 0;
  simulator.on('request', (req) => { if (req.url === smokeConfig.targetPath) requests++; });
  let pool: Pool | undefined;
  let redis: Redis | undefined;
  let redisTarget: RedisTarget | undefined;
  let ownsFixture = false;
  const ownedQueues: string[] = [];
  let stage = 'Test configuration validation';

  try {
    const config = { ...loadCheckEnvironment('pipeline'), concurrency: smokeConfig.concurrency,
      rate: smokeConfig.rate, tickMs: smokeConfig.tickMs, leaseMs: smokeConfig.leaseMs, priorityAgingMs: smokeConfig.priorityAgingMs };
    redisTarget = config.redis;
    stage = 'Loopback Redis database 1 connection';
    redis = new Redis({ ...checksConnection(config.redis), retryStrategy: () => null });
    redis.on('error', () => {});
    await redis.connect();
    if (await redis.ping() !== 'PONG') throw new SmokeIssue('Loopback Redis database 1 did not answer PING.');
    isolation.beforeKeys = await countKeys(redis, `${prefix}-*:*`);
    if (isolation.beforeKeys) throw new SmokeIssue('The proposed test queue namespace was already occupied.');
    stage = 'Guarded pulse_test connection';
    const testPool = pool = await createTestPool();
    pool.on('error', () => { report.error ??= 'An idle pulse_test connection failed.'; });
    isolation.beforeDb = await countFixtures(pool, owner);
    if (Object.values(isolation.beforeDb).some(Boolean)) throw new SmokeIssue('The proposed test database fixture was already occupied.');
    stage = 'Loopback simulator startup';
    simulator.listen(0, '127.0.0.1');
    await once(simulator, 'listening');
    const address = simulator.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new SmokeIssue('Simulator did not bind to loopback.');
    const origin = `http://127.0.0.1:${address.port}`;
    const monitors = validateMonitorEnvironment({ NODE_ENV: 'test', SIMULATOR_ORIGIN: origin });
    const url = origin + smokeConfig.targetPath;
    stage = 'Disposable owner creation';
    ownsFixture = true;
    await pool.query('INSERT INTO users (id,name,email,password_hash) VALUES ($1,$2,$3,$4)',
      [owner, 'Phase 11A smoke fixture', `${owner}@example.test`, 'not-a-login-fixture']);

    for (const mode of modes) {
      signal.throwIfAborted();
      const summary: SmokeRun = { mode, elapsedMs: 0, simulatorRequests: 0, counts: [], duplicateRunIds: null, pendingSlots: null, error: null };
      report.runs.push(summary);
      const ids = targets.map(() => randomUUID());
      const namespace = `${prefix}-${mode.toLowerCase()}`;
      ownedQueues.push(namespace);
      let worker: ReturnType<typeof startCheckWorker> | undefined;
      let stopScheduler: ReturnType<typeof startScheduler> | undefined;
      let stopTimer: NodeJS.Timeout | undefined;
      let started: number | undefined;
      let workerErrors = 0;
      let requestsBefore = requests;
      const readCounts = () => testPool.query<{ monitor_id: string; checks: number; gaps: number; duplicate: number }>(`
        SELECT monitor_id, count(*) FILTER (WHERE outcome <> 'GAP')::int AS checks,
          count(*) FILTER (WHERE outcome = 'GAP')::int AS gaps, (count(*) - count(DISTINCT run_id))::int AS duplicate
        FROM check_results WHERE monitor_id = ANY($1::uuid[]) AND kind = 'SCHEDULED' GROUP BY monitor_id`, [ids]);
      const stop = () => {
        schedulerStop ??= (async () => { try { await stopScheduler?.(); } finally { await worker?.close(); } })();
        return schedulerStop;
      };
      let schedulerStop: Promise<void> | undefined;
      try {
        stage = `${mode} worker startup`;
        worker = startCheckWorker(pool, { ...config, monitors }, namespace);
        worker.worker.on('error', () => workerErrors++);
        worker.worker.on('failed', () => workerErrors++);
        await within(worker.worker.waitUntilReady(), 5_000, `${mode} worker did not connect to Redis in five seconds.`);
        stage = `${mode} fixture monitor creation`;
        await pool.query(`INSERT INTO monitors (id,user_id,name,url,priority,scheduling_mode,latency_threshold_ms,next_check_at,notifications_enabled)
          SELECT fixture.id,$1,fixture.name,$2,fixture.priority,$3,700,clock_timestamp(),false
          FROM unnest($4::uuid[],$5::text[],$6::text[]) AS fixture(id,name,priority)`,
        [owner, url, mode, ids, targets.map(({ id }) => id), targets.map(({ tier }) => tier)]);
        stage = `${mode} scheduled pipeline`;
        signal.throwIfAborted();
        started = performance.now();
        requestsBefore = requests;
        stopScheduler = startScheduler(pool, config, { prefix: namespace, monitorIds: ids, notifications: false });
        stopTimer = setTimeout(() => { void stop().catch(() => {}); }, smokeConfig.stopSchedulingAtMs);
        do {
          const { rows } = await readCounts();
          if (rows.length === targets.length && rows.every((row) => row.checks > 0)) break;
          if (workerErrors) throw new SmokeIssue(`${mode} check worker reported ${workerErrors} errors.`);
          await delay(800, undefined, { signal });
        } while (performance.now() - started < smokeConfig.stopSchedulingAtMs);
      } catch (error) {
        summary.error = safeError(stage, error);
      } finally {
        clearTimeout(stopTimer);
        await stop().catch((error) => { summary.error ??= safeError(`${mode} pipeline shutdown`, error); });
        summary.elapsedMs = started === undefined ? 0 : Math.round(performance.now() - started);
        summary.simulatorRequests = requests - requestsBefore;
      }
      if (started !== undefined && !summary.error) {
        stage = `${mode} persisted observation verification`;
        const { rows } = await readCounts();
        const counts = new Map(rows.map((row) => [row.monitor_id, row]));
        summary.counts = targets.map((target, index) => ({ target: target.id, tier: target.tier,
          checks: counts.get(ids[index])?.checks ?? 0, gaps: counts.get(ids[index])?.gaps ?? 0 }));
        const { rows: [slots] } = await pool.query<{ pending: number; duplicate: number }>(
          'SELECT count(*)::int AS pending, (count(*) - count(DISTINCT run_id))::int AS duplicate FROM monitor_runs WHERE monitor_id = ANY($1::uuid[])', [ids]);
        summary.pendingSlots = slots.pending;
        summary.duplicateRunIds = slots.duplicate + rows.reduce((sum, row) => sum + row.duplicate, 0);
        if (workerErrors) summary.error = `${mode} check worker reported ${workerErrors} errors.`;
        else if (summary.elapsedMs > smokeConfig.maximumModeMs) summary.error = `${mode} exceeded the 30-second live budget.`;
        else if (summary.counts.some(({ checks }) => !checks) || summary.duplicateRunIds) {
          summary.error = `${mode} did not persist a unique scheduled observation for every tier.`;
        }
      }
      if (summary.error) throw new SmokeIssue(summary.error);
    }
    if (!report.error) report.status = 'passed';
  } catch (error) {
    report.error = safeError(stage, error);
  } finally {
    async function clean(label: string, action: () => Promise<void>) {
      try { await action(); }
      catch (error) {
        report.status = 'failed';
        report.error = [report.error, safeError(label, error)].filter(Boolean).join(' ');
      }
    }
    const testPool = pool;
    const testRedis = redis;
    const target = redisTarget;
    if (testPool) await clean('Database fixture cleanup', async () => {
      try {
        if (ownsFixture) await removeFixtures(testPool, owner);
        isolation.afterDb = await countFixtures(testPool, owner);
        if (Object.values(isolation.afterDb).some(Boolean)) throw new SmokeIssue('Some owned database fixtures remain.');
      } finally { await testPool.end(); }
    });
    if (testRedis && target) await clean('Redis namespace cleanup', async () => {
      try {
        for (const namespace of ownedQueues) {
          await clean('Owned queue removal', async () => {
            const queue = createChecksQueue(target, namespace);
            try {
              await within(queue.queue.waitUntilReady(), 5_000, 'Owned Redis queue did not become ready for cleanup.');
              await queue.queue.obliterate({ force: true });
            }
            catch (error) { queue.client.disconnect(); throw error; }
            finally { await queue.close(); }
          });
        }
        if (isolation.beforeKeys !== null) isolation.afterKeys = await countKeys(testRedis, `${prefix}-*:*`);
        if (isolation.afterKeys) throw new SmokeIssue('Some owned Redis queue keys remain.');
      } finally { testRedis.disconnect(); }
    });
    if (simulator.listening) await clean('Simulator shutdown', async () => {
      await new Promise<void>((done, fail) => simulator.close((error) => error ? fail(error) : done()));
    });
  }
  return report;
}

try {
  const save = await requireOffline(smokeConfig.seed);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const report = await runSmoke(controller.signal);
    await save(report);
    console.log(JSON.stringify(report, null, 2));
    if (report.status !== 'passed') process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
} catch (error) {
  console.error(safeError('Benchmark report setup or write', error));
  process.exitCode = 1;
}
