import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir, open, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { selectScenario } from '../../simulator/src/scenarios.js';
import { loadCheckEnvironment, validateMonitorEnvironment } from '../src/config/env.js';
import { createTestPool, withTransaction } from '../src/db/pool.js';
import { checksConnection, checksQueueName, createChecksQueue, type CheckJob } from '../src/queues/index.js';
import { startScheduler } from '../src/scheduler.js';
import { processCheckJob } from '../src/workers/check-worker.js';
import { countFixtures, countKeys, removeFixtures } from './fixture.js';
import { budgetAllows, capacityCases, checkIsolation, checkpoint, defaultCases, directory, limits, rawReport,
  results, resumable, runtime, seed, type Attempt, type Case, type Incident, type Report, type Sample } from './live-metrics.js';
import { toolchain } from './metrics.js';
import { buildWorkload, tiers, type Target } from './workload.js';

type Config = ReturnType<typeof loadCheckEnvironment>;
const originPattern = /^http:\/\/127\.0\.0\.1:\d+$/;
const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const repo = new URL('../../', import.meta.url);
const lockFile = new URL('.phase-11b.lock', directory);

function message(stage: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const detail = error instanceof Error ? error.message : '';
  if (/^Could not connect to and verify pulse_test(?: \([A-Z0-9_]+\))?\.$/.test(detail)) return detail;
  return `${stage}${code && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ''}.`;
}

export function inputs(config: Case): Target[] {
  if (config.count === 5) return buildWorkload(seed).targets.filter(target => target.tier === 'CRITICAL');
  return Array.from({ length: config.count / 100 }, (_, index) => buildWorkload(seed + index).targets.map(target => ({
    ...target, id: index ? `${target.id}-${index + 1}` : target.id,
  }))).flat();
}

export function plan(cases: Case[]) {
  return { seed, limits, runtime, cases: cases.map(config => {
    const offered = inputs(config).reduce((total, target) => total + 1_000 / (
      { CRITICAL: 5_000, STANDARD: 30_000, LOW: 60_000 }[target.tier]), 0);
    return { ...config, baselineOfferedPerSecond: offered, nominalProbeEstimate: Math.ceil(offered * config.durationMs / 1000) };
  }), scheduledMinutesUpper: cases.reduce((sum, config) => sum + config.durationMs, 0) / 60_000,
  workload: 'Worker instances in one process. Healthy arrivals use the seeded simulator. Detection uses four rounds on the same loopback socket.',
  cleanup: 'Stop scoped dispatch, drain for at most five seconds, close workers and owned sockets, verify only owned database rows and queue keys.',
  note: 'Estimates use base intervals. Adaptation can decrease probes and confirmation can increase them. Live limits use time and admission permits.' };
}

function prefix(id: string) {
  if (!uuidPattern.test(id)) throw new Error('Invalid benchmark attempt identity.');
  return `pulse-phase11b-${id}`;
}

function ownerId(id: string, index: number) {
  const hash = createHash('sha256').update(prefix(id) + `/${index}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
}

function owners(attempt: Attempt) {
  return Array.from({ length: Math.ceil(attempt.config.count / runtime.fixtureQuota) }, (_, index) => ownerId(attempt.id, index));
}

async function ownedRows(pool: Pool, ids: string[]) {
  const scoped = await Promise.all(ids.map(id => countFixtures(pool, id)));
  return scoped.reduce((n, row) => n + Object.values(row).reduce((a, b) => a + b, 0), 0);
}

function redisClient(redis: Config['redis']) {
  const client = new Redis({ ...checksConnection(redis), retryStrategy: () => null });
  client.on('error', () => {});
  return client;
}

async function bounded<T>(promise: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(), { code: 'DEADLINE' })), ms);
  })]); } finally { clearTimeout(timer); }
}

async function cleanFixture(pool: Pool, scan: Redis, config: Config, attempt: Attempt) {
  const ids = owners(attempt);
  const namespace = prefix(attempt.id);
  const failures: string[] = [];
  try {
    for (const id of ids) await removeFixtures(pool, id, true);
    attempt.cleanup.afterRows = await ownedRows(pool, ids);
  } catch (error) { failures.push(message('Owned database cleanup failed', error)); }
  try {
    if (await countKeys(scan, `${namespace}:*`)) {
      const queue = createChecksQueue(config.redis, namespace);
      try {
        await bounded(queue.queue.waitUntilReady(), 5_000);
        await queue.queue.obliterate({ force: true });
      } catch (error) { queue.client.disconnect(); throw error; }
      finally { await queue.close(); }
    }
    attempt.cleanup.afterKeys = await countKeys(scan, `${namespace}:*`);
  } catch (error) { failures.push(message('Owned Redis cleanup failed', error)); }
  if (attempt.cleanup.afterRows !== 0 || attempt.cleanup.afterKeys !== 0) failures.push('Owned cleanup could not be verified.');
  return failures;
}

type Budget = { permit: () => Promise<boolean>; remainingMs: () => number; signal: AbortSignal; save: () => Promise<void> };
async function runCase(attempt: Attempt, config: Config, budget: Budget) {
  const ids = owners(attempt);
  const namespace = prefix(attempt.id);
  const targetSpec = inputs(attempt.config);
  const targetIds: string[] = targetSpec.map(() => randomUUID());
  const byDbId = new Map(targetIds.map((id, i) => [id, targetSpec[i].id]));
  const byLabel = new Map(targetSpec.map(t => [t.id, t]));
  const outages = new Set<string>();
  const queueTimes = new Map<string, number>();
  const seenIncidents = new Map<string, Incident>();
  const workers: Worker<CheckJob>[] = [];
  const shutdown = new AbortController();
  const workSignal = new AbortController();
  const lifecycle = AbortSignal.any([budget.signal, shutdown.signal]);
  const monitored = attempt.config.id === 'detection';
  const cpu = process.cpuUsage();
  const entered = performance.now();
  let start = entered;
  let wall = Date.now();
  const now = () => Math.round(performance.now() - start);
  let pool: Pool | undefined;
  let redis: Redis | undefined;
  let queue: ReturnType<typeof createChecksQueue> | undefined;
  let stopScheduler: ReturnType<typeof startScheduler> | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let failed = '';
  let active = 0;
  let accepting = true;
  let stage = 'Guarded startup';
  let canClean = false;
  let started = false;
  let readFailures = 0;
  let workerFaults = 0;

  function halt(reason: string) {
    failed ||= reason;
    shutdown.abort();
  }
  function infrastructure(label: string, error: unknown) {
    if (attempt.infra.length < 64) attempt.infra.push(message(`${now()} ms ${label}`, error));
  }
  const server = createServer((req, res) => {
    const target = req.url?.slice(1) ?? '';
    if (req.method !== 'GET' || !byLabel.has(target)) return res.writeHead(404).end();
    const at = now();
    const scenario = selectScenario(outages.has(target) ? '/failure' : '/healthy', seed, at)!;
    attempt.probes.push([target, at, scenario.status]);
    res.writeHead(scenario.status, { 'Content-Type': 'text/plain' }).end(String(scenario.status));
  });

  try {
    const db = pool = await createTestPool();
    db.on('error', error => infrastructure('idle database connection', error));
    if (db.options.max !== runtime.poolMax) throw Object.assign(new Error(), { code: 'POOL_LIMIT' });
    const scan = redis = redisClient(config.redis);
    await scan.connect();
    await scan.ping();
    const { rows: [identity] } = await db.query<{ name: string }>('SELECT current_database() AS name');
    attempt.cleanup.beforeRows = await ownedRows(db, ids);
    attempt.cleanup.beforeKeys = await countKeys(scan, `${namespace}:*`);
    if (identity.name !== 'pulse_test' || attempt.cleanup.beforeRows || attempt.cleanup.beforeKeys) {
      throw Object.assign(new Error(), { code: 'ISOLATION_REFUSED' });
    }
    canClean = true;
    stage = 'Loopback simulator startup';
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    const origin = typeof addr === 'object' && addr ? `http://${addr.address}:${addr.port}` : '';
    if (!originPattern.test(origin)) throw Object.assign(new Error(), { code: 'TARGET_REFUSED' });
    const policy = validateMonitorEnvironment({ NODE_ENV: 'test', SIMULATOR_ORIGIN: origin, MONITOR_LIMIT: process.env.MONITOR_LIMIT });
    const perOwner = targetSpec.map((_, i) => ids[Math.floor(i / runtime.fixtureQuota)]);
    if (ids.some(id => perOwner.filter(owner => owner === id).length > policy.limit)) throw Object.assign(new Error(), { code: 'ACCOUNT_QUOTA' });
    stage = 'Worker startup';
    queue = createChecksQueue(config.redis, namespace);
    await bounded(queue.queue.waitUntilReady(), 5_000);
    for (let i = 0; i < attempt.config.workers; i++) {
      const worker = new Worker<CheckJob>(checksQueueName, async job => {
        if (!accepting || workSignal.signal.aborted) return;
        active++;
        try {
          if (!(await budget.permit())) {
            if (!budget.signal.aborted) halt('Probe admission budget reached.');
            return;
          }
          if (!accepting || workSignal.signal.aborted) return;
          queueTimes.set(job.data.runId, Math.max(0, Date.now() - job.timestamp));
          await processCheckJob(db, job, config.leaseMs, policy, workSignal.signal);
        } finally { active--; }
      }, { prefix: namespace, connection: checksConnection(config.redis, true), concurrency: config.concurrency,
        limiter: { max: config.rate, duration: 1_000 } });
      function fault(error: unknown) {
        infrastructure('worker/Redis error', error);
        if (++workerFaults >= 3) halt('Persistent worker or Redis errors.');
      }
      worker.on('error', fault);
      worker.on('failed', (_job, error) => fault(error));
      workers.push(worker);
    }
    await bounded(Promise.all(workers.map(worker => worker.waitUntilReady())), 5_000);

    stage = 'Scoped fixture creation';
    await withTransaction(db, async client => {
      await client.query(`INSERT INTO users (id,name,email,password_hash)
        SELECT id,'Phase 11B fixture',id::text || '@example.test','benchmark-only' FROM unnest($1::uuid[]) AS u(id)`, [ids]);
      await client.query(`INSERT INTO monitors (id,user_id,name,url,priority,scheduling_mode,latency_threshold_ms,next_check_at,notifications_enabled)
        SELECT id,owner,name,$1 || '/' || name,priority,$2,700,
          statement_timestamp() + (750 + phase) * interval '1 millisecond',false
        FROM unnest($3::uuid[],$4::uuid[],$5::text[],$6::text[],$7::int[]) AS v(id,owner,name,priority,phase)`,
      [origin, attempt.config.mode, targetIds, perOwner, targetSpec.map(t => t.id), targetSpec.map(t => t.tier), targetSpec.map(t => t.initialDueMs)]);
    });
    const { rows: [scope] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM monitors
      WHERE id = ANY($1::uuid[]) AND user_id = ANY($2::uuid[]) AND NOT notifications_enabled
      AND url = $3 || '/' || name AND status = 'ACTIVE'`, [targetIds, ids, origin]);
    checkIsolation({ database: identity.name, redisDb: config.redis.db, redisHost: config.redis.host,
      origin, ids: targetIds, matches: scope.count, expected: targetSpec.length,
      beforeRows: attempt.cleanup.beforeRows, beforeKeys: attempt.cleanup.beforeKeys });
    lifecycle.throwIfAborted();
    stage = 'Scheduled execution';
    start = performance.now();
    wall = Date.now();
    started = true;
    const runMs = Math.min(attempt.config.durationMs, budget.remainingMs());
    watchdog = setTimeout(() => {
      if (monitored || runMs < attempt.config.durationMs) halt(monitored ? 'Detection case reached its time ceiling.' : 'Live time budget reached.');
      else shutdown.abort();
    }, Math.max(0, runMs));
    stopScheduler = startScheduler(db, config, { prefix: namespace, monitorIds: targetIds, notifications: false });

    async function snapshot(boundaryMs: number) {
      const before = now();
      const [dbSample, counts] = await Promise.all([
        db.query<{ epoch: string; overdue: number; oldest: number; slots: number; low: number; min_low: number | null }>(`
          SELECT (extract(epoch FROM statement_timestamp()) * 1000)::text AS epoch,
            count(*) FILTER (WHERE next_check_at < statement_timestamp() AND r.monitor_id IS NULL)::int AS overdue,
            coalesce(max(extract(epoch FROM statement_timestamp() - next_check_at)*1000)
              FILTER (WHERE next_check_at < statement_timestamp() AND r.monitor_id IS NULL),0)::int AS oldest,
            count(r.monitor_id)::int AS slots, count(*) FILTER (WHERE priority = 'LOW' AND healthy_streak >= 10)::int AS low,
            min(healthy_streak) FILTER (WHERE priority = 'LOW') AS min_low
          FROM monitors m LEFT JOIN monitor_runs r ON r.monitor_id = m.id WHERE m.id = ANY($1::uuid[])`, [targetIds])
          .then(result => ({ sample: result.rows[0], after: now() })),
        queue!.queue.getJobCounts('waiting', 'active', 'delayed'),
      ]);
      const { sample, after } = dbSample;
      const usage = process.cpuUsage(cpu);
      attempt.samples.push({ boundaryMs, observedMs: Math.round((before + after) / 2), dbOffsetMs: Number(sample.epoch) - wall - (before + after) / 2,
        dbRttMs: after - before, waiting: counts.waiting, active: counts.active, delayed: counts.delayed, overdue: sample.overdue,
        oldestMs: sample.oldest, slots: sample.slots, healthyLow: sample.low, minLow: sample.min_low,
        cpuMs: Math.round((usage.user + usage.system) / 1000), rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20), infraErrors: attempt.infra.length });
    }

    async function measurements() {
      for (let boundary = 0; boundary <= runMs; boundary += runtime.sampleMs) {
        await sleep(Math.max(0, boundary - now()), undefined, { signal: lifecycle });
        try {
          await snapshot(boundary);
          readFailures = 0;
          attempt.elapsedMs = Math.round(performance.now() - entered);
          if (boundary % 60_000 === 0) await budget.save();
          if (attempt.config.id.startsWith('capacity')) {
            const recent = attempt.samples.slice(-3);
            const rising = recent.length === 3 && recent.every((sample, i) => i === 0 || sample.overdue + sample.waiting > recent[i - 1].overdue + recent[i - 1].waiting + 1);
            if (rising || recent.at(-1)!.rssMiB > attempt.host.memoryGiB * 1024 * 0.65) halt('Capacity safety threshold reached.');
          }
        } catch (error) {
          infrastructure('sample read or checkpoint failed', error);
          if (++readFailures >= 2) halt('Persistent database, Redis or checkpoint failure.');
        }
        if (!monitored && boundary === runMs) return;
      }
    }

    async function readIncidents() {
      const before = now();
      const { rows: [sample] } = await db.query<{ ready: number; incidents: Array<{ id: string; target: string; first: number; resolved: boolean }> }>(`
        SELECT (SELECT count(*)::int FROM monitors WHERE id = ANY($1::uuid[]) AND health = 'HEALTHY') AS ready,
          coalesce(json_agg(json_build_object('id', i.id, 'target', i.monitor_id,
            'first', extract(epoch FROM coalesce(failure.started_at, i.first_failure_at)) * 1000, 'resolved', i.resolved_at IS NOT NULL)
            ORDER BY i.first_failure_at, i.id), '[]'::json) AS incidents
        FROM incidents i LEFT JOIN LATERAL (SELECT started_at FROM check_results c
          WHERE c.monitor_id = i.monitor_id AND c.finished_at = i.first_failure_at AND kind = 'SCHEDULED' AND outcome = 'FAILED'
          ORDER BY run_id LIMIT 1) failure ON true WHERE i.monitor_id = ANY($1::uuid[])`, [targetIds]);
      const observed = now();
      attempt.incidentReads.push([observed, observed - before]);
      for (const incident of sample.incidents) {
        const saved = seenIncidents.get(incident.id);
        if (!saved) {
          const row = { id: `incident-${seenIncidents.size + 1}`, target: byDbId.get(incident.target)!,
            firstFailureMs: Math.round(incident.first - wall), firstVisibleMs: observed,
            resolvedVisibleMs: incident.resolved ? observed : null };
          seenIncidents.set(incident.id, row);
          attempt.incidents.push(row);
        } else if (incident.resolved && saved.resolvedVisibleMs === null) saved.resolvedVisibleMs = observed;
      }
      return sample.ready === targetSpec.length && [...seenIncidents.values()].every(i => i.resolvedVisibleMs !== null);
    }

    async function detection() {
      const frozen = buildWorkload(seed).episodes.filter(episode => episode.tier === 'CRITICAL' && episode.length === 'sustained');
      for (let round = 0; round < 4; round++) for (const target of targetSpec) {
        const episode = frozen.filter(item => item.monitorId === target.id)[round];
        attempt.episodes.push({ id: `${target.id}-round-${round + 1}`, target: target.id,
          offsetMs: episode.onsetMs % 5_000, onsetMs: null, endMs: null });
      }
      let allHealthy = false;
      let done = false;
      let failures = 0;
      const poll = (async () => {
        while (!done && !lifecycle.aborted) {
          try { allHealthy = await readIncidents(); failures = 0; }
          catch (error) {
            allHealthy = false;
            infrastructure('incident visibility read failed', error);
            if (++failures >= 2) halt('Persistent incident reader database errors.');
          }
          await sleep(runtime.incidentPollMs, undefined, { signal: lifecycle }).catch(() => {});
        }
      })();
      const waitHealthy = async () => {
        while (!allHealthy) await sleep(150, undefined, { signal: lifecycle });
      };
      try {
        await waitHealthy();
        const fromMs = now();
        attempt.windows.push({ label: 'detection', fromMs, toMs: fromMs });
        for (let round = 0; round < 4; round++) {
          await sleep(2_000, undefined, { signal: lifecycle });
          const group = attempt.episodes.slice(round * 5, (round + 1) * 5);
          await Promise.all(group.map(async episode => {
            await sleep(episode.offsetMs, undefined, { signal: lifecycle });
            allHealthy = false;
            episode.onsetMs = now();
            outages.add(episode.target);
            await sleep(runtime.outageMs, undefined, { signal: lifecycle });
            episode.endMs = now();
            outages.delete(episode.target);
          }));
          allHealthy = false;
          await waitHealthy();
        }
      } finally {
        done = true;
        if (attempt.windows[0]) attempt.windows[0].toMs = now();
        await poll;
      }
    }

    try {
      if (monitored) {
        const observe = measurements().catch(error => { if (!lifecycle.aborted) halt(message('Measurement loop failed', error)); });
        try { await detection(); } finally { shutdown.abort(); await observe; }
      } else {
        attempt.windows = attempt.config.windows;
        await measurements();
      }
    } catch (error) {
      if (!lifecycle.aborted) halt(message('Measurement failed', error));
    } finally {
      clearTimeout(watchdog);
      const stoppingAt = now();
      if (!monitored && stoppingAt < attempt.config.durationMs - runtime.sampleMs) {
        attempt.windows = attempt.windows.filter(window => window.fromMs < stoppingAt)
          .map(window => ({ ...window, toMs: Math.min(window.toMs, stoppingAt) }));
      }
      for (const window of attempt.windows) {
        for (const boundary of [window.fromMs, window.toMs]) {
          if (!attempt.samples.some(sample => sample.boundaryMs === boundary) && boundary >= stoppingAt - 1_500 && boundary <= stoppingAt) {
            try { await snapshot(boundary); } catch (error) { infrastructure('boundary sample failed', error); }
          }
        }
      }
    }
  } catch (error) {
    failed ||= message(stage, error);
  } finally {
    clearTimeout(watchdog);
    shutdown.abort();
    accepting = false;
    const safe = async (label: string, action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { failed = [failed, message(label, error)].filter(Boolean).join(' '); }
    };
    await safe('Scheduler shutdown failed', () => bounded(stopScheduler?.() ?? Promise.resolve(), 8_000));
    const drainUntil = performance.now() + runtime.drainMs;
    while (active && performance.now() < drainUntil) await sleep(100);
    workSignal.abort();
    await safe('Worker close failed', async () => {
      await Promise.all(workers.map(async worker => {
        try { await bounded(worker.close(active > 0), 5_000); }
        catch (error) { await worker.disconnect(); throw error; }
      }));
    });
    if (active) {
      const settleUntil = performance.now() + 3_000;
      while (active && performance.now() < settleUntil) await sleep(100);
      if (active) failed = [failed, 'Worker drain did not settle before the final read.'].filter(Boolean).join(' ');
    }
    await safe('Observer queue close failed', async () => { await queue?.close(); });
    if (started && pool) await safe('Final scoped result read failed', async () => {
      const { rows } = await pool!.query<{ monitor_id: string; run_id: string; revision: number; scheduled_at: Date;
        started_at: Date | null; finished_at: Date; outcome: string; error_kind: string | null; duration_ms: number | null }>(`
        SELECT monitor_id,run_id,revision,scheduled_at,started_at,finished_at,outcome,error_kind,duration_ms
        FROM check_results WHERE monitor_id = ANY($1::uuid[]) AND kind = 'SCHEDULED' ORDER BY finished_at,run_id`, [targetIds]);
      const dateOffset = (time: number) => {
        const nearest = attempt.samples.reduce<Sample | undefined>((best, sample) => !best || Math.abs(sample.observedMs - time) <
          Math.abs(best.observedMs - time) ? sample : best, undefined);
        return nearest?.dbOffsetMs ?? 0;
      };
      const unique = new Set<string>();
      attempt.duplicateOutcomes = 0;
      for (const row of rows) {
        const target = byDbId.get(row.monitor_id)!;
        const due = row.scheduled_at.getTime() - wall;
        const finished = row.finished_at.getTime() - wall;
        const key = `${target}/${row.revision}/${due}`;
        if (unique.has(key)) attempt.duplicateOutcomes++;
        unique.add(key);
        attempt.checks.push([target, Math.round(due - dateOffset(due)), row.started_at ? row.started_at.getTime() - wall : null,
          Math.round(finished - (row.outcome === 'GAP' ? dateOffset(finished) : 0)), row.outcome, row.error_kind,
          queueTimes.get(row.run_id) ?? null, row.duration_ms]);
      }
    });
    if (pool && redis && canClean) {
      const failures = await cleanFixture(pool, redis, config, attempt);
      if (failures.length) failed = [failed, ...failures].filter(Boolean).join(' ');
    }
    redis?.disconnect();
    await safe('Database pool close failed', async () => { await pool?.end(); });
    if (server.listening) await safe('Loopback simulator close failed', () => new Promise<void>(done => {
      server.close(() => done()); server.closeAllConnections();
    }));
    attempt.elapsedMs = Math.round(performance.now() - entered);
    attempt.error = failed || null;
    attempt.status = budget.signal.aborted ? 'interrupted' : /budget|threshold|ceiling/i.test(failed) ? 'truncated'
      : failed ? 'failed' : 'complete';
  }
}

export async function fingerprint() {
  const dirs = ['backend/bench', 'backend/src/scheduling', 'backend/src/modules/checks', 'backend/src/modules/incidents',
    'backend/src/modules/monitors', 'backend/src/queues', 'backend/src/config', 'backend/src/db', 'backend/migrations', 'simulator/src'];
  const hash = createHash('sha256').update(JSON.stringify({ defaultCases, capacityCases, runtime, limits, seed }));
  const files = ['backend/src/scheduler.ts', 'backend/src/workers/check-worker.ts', 'package-lock.json'];
  for (const dir of dirs) for (const file of (await readdir(new URL(`${dir}/`, repo))).sort()) {
    if (file.endsWith('.ts') || file.endsWith('.sql')) files.push(`${dir}/${file}`);
  }
  for (const file of files) hash.update(file).update(await readFile(new URL(file, repo)));
  return hash.digest('hex');
}

async function loadReport() {
  try { return JSON.parse(await readFile(rawReport, 'utf8')) as Report; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function lock() {
  try { return await open(lockFile, 'wx'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockFile, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) throw error;
    try { process.kill(pid, 0); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      await unlink(lockFile);
      return open(lockFile, 'wx');
    }
    throw error;
  }
}

async function main() {
  const flags = process.argv.slice(2);
  if (flags.some(flag => !['--plan', '--capacity', '--default', '--resume'].includes(flag))
    || new Set(flags).size !== flags.length || (flags.includes('--default') && flags.includes('--capacity'))) {
    throw new Error('Use --plan, --default --resume, or --capacity --resume.');
  }
  const capacity = flags.includes('--capacity');
  const cases = capacity ? capacityCases : defaultCases;
  if (flags.includes('--plan')) { console.log(JSON.stringify(plan(cases), null, 2)); return; }
  if (!flags.includes('--default') && !capacity) throw new Error('Explicit --default or --capacity is required for live work.');
  const file = await lock();
  try {
    await file.writeFile(String(process.pid));
    const hash = await fingerprint();
    const previous = await loadReport();
    if (previous && (previous.version !== 1 || previous.fingerprint !== hash)) throw new Error('Report fingerprint differs. Existing measurements were preserved.');
    if (previous && !flags.includes('--resume')) throw new Error('An existing report requires --resume.');
    const report: Report = previous ?? { version: 1, fingerprint: hash, suite: 'default', attempts: [] };
    if (capacity) {
      const stable = results(report).rows.filter(row => row.label === 'scaling' && row.status === 'complete' &&
        !row.warnings.length && (row.through ?? 0) >= 3.0);
      if (!defaultCases.filter(item => item.id.startsWith('priority')).every(config => stable.some(row => row.case === config.id))) {
        throw new Error('Capacity requires a complete, stable 100-monitor baseline.');
      }
      report.suite = 'capacity';
      console.log(JSON.stringify(plan(cases), null, 2));
    }
    const loaded = loadCheckEnvironment('pipeline');
    const config = { ...loaded, rate: runtime.rate, tickMs: runtime.tickMs, concurrency: runtime.concurrencyPerWorker,
      leaseMs: runtime.leaseMs, priorityAgingMs: runtime.agingMs };
    for (const old of report.attempts.filter(attempt => ['running', 'interrupted', 'failed', 'truncated'].includes(attempt.status) &&
      (attempt.cleanup.afterRows !== 0 || attempt.cleanup.afterKeys !== 0))) {
      if (old.status === 'running') {
        old.status = 'interrupted';
        old.elapsedMs = Math.max(old.elapsedMs, Date.now() - Date.parse(old.takenAt));
        old.error = 'Previous execution ended without a terminal checkpoint. Reserved permits and elapsed time were retained conservatively.';
      }
      const pool = await createTestPool();
      const redis = redisClient(config.redis);
      try {
        await redis.connect();
        const failures = await cleanFixture(pool, redis, config, old);
        await checkpoint(report);
        if (failures.length) throw new Error(failures.join(' '));
      } finally { redis.disconnect(); await pool.end(); }
    }
    const group = (attempt: Attempt) => attempt.config.id.startsWith('capacity') === capacity;
    let permits = report.attempts.filter(group).reduce((n, attempt) => n + attempt.permits, 0);
    const usedMs = report.attempts.filter(group).reduce((n, attempt) => n + attempt.elapsedMs, 0);
    const beginning = performance.now();
    const remainingMs = () => limits.liveMs - limits.cleanupReserveMs - usedMs - (performance.now() - beginning);
    const controller = new AbortController();
    const interrupt = () => controller.abort();
    const watchdog = setTimeout(interrupt, Math.max(0, remainingMs()));
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    let writing = Promise.resolve();
    const save = () => { writing = writing.then(() => checkpoint(report)); return writing; };
    try {
      for (const item of cases) {
        if (report.attempts.some(attempt => resumable(attempt, item))) { console.log(`Resume preserved ${item.id}.`); continue; }
        if (controller.signal.aborted || !budgetAllows(limits.liveMs - limits.cleanupReserveMs - remainingMs(), permits)) {
          console.log('Live budget exhausted before the next case.'); process.exitCode = 1; break;
        }
        const attempt: Attempt = { id: randomUUID(), config: item, status: 'running', host: toolchain(), takenAt: new Date().toISOString(),
          elapsedMs: 0, permits: 0, targets: inputs(item).map(({ id, tier, initialDueMs }) => ({ id, tier, initialDueMs })),
          probes: [], checks: [], samples: [], episodes: [], incidents: [], incidentReads: [],
          windows: [], duplicateOutcomes: null, error: null, infra: [], cleanup: { beforeRows: null, beforeKeys: null, afterRows: null, afterKeys: null } };
        report.attempts.push(attempt);
        await save();
        console.log(`Started ${item.id} (${item.count} monitors, ${item.workers} worker instances).`);
        let used = 0;
        let reservation = Promise.resolve();
        await runCase(attempt, config, { signal: controller.signal, remainingMs, save,
          async permit() {
            if (controller.signal.aborted) return false;
            if (used >= attempt.permits) {
              const grant = Math.min(128, limits.probes - permits);
              if (!grant) return false;
              permits += grant;
              attempt.permits += grant;
              reservation = save();
            }
            used++;
            await reservation;
            return !controller.signal.aborted;
          },
        });
        permits -= attempt.permits - used;
        attempt.permits = used;
        await save();
        console.log(`Checkpointed ${item.id}: ${attempt.status}; ${attempt.probes.length} starts; cleanup rows/keys ${attempt.cleanup.afterRows}/${attempt.cleanup.afterKeys}.`);
        if (attempt.status !== 'complete') { process.exitCode = 1; break; }
        if (capacity && results(report).rows.some(row => row.attempt === attempt.id && row.warnings.length)) break;
      }
    } finally {
      clearTimeout(watchdog);
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  } finally { await file.close(); await unlink(lockFile); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error: unknown) => {
    const exact = error instanceof Error && /^(?:Use --plan|Explicit --default|Report fingerprint differs|An existing report requires|Capacity requires)/.test(error.message);
    console.error(exact ? (error as Error).message : message('Live benchmark stopped', error));
    process.exitCode = 1;
  });
}
