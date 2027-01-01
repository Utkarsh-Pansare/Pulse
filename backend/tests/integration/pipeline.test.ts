import { randomBytes, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'bullmq';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSimulatorServer } from '../../../simulator/src/server.js';
import { rankJob, withPrioritized } from '../../bench/queue-order.js';
import { createApp } from '../../src/app.js';
import { loadCheckEnvironment, validateAuthEnvironment, validateMonitorEnvironment } from '../../src/config/env.js';
import { createTestPool } from '../../src/db/pool.js';
import { signSession } from '../../src/modules/auth/session.js';
import { applyCheck } from '../../src/modules/checks/apply.js';
import { claimRun, type RunSlot } from '../../src/modules/checks/runs.js';
import { checksConnection, checksQueueName, createChecksQueue, dispatchJobId, type CheckJob } from '../../src/queues/index.js';
import { startScheduler } from '../../src/scheduler.js';
import { dispatchChecks } from '../../src/scheduling/dispatch.js';
import { processCheckJob, startCheckWorker } from '../../src/workers/check-worker.js';

const timeout = 35_000;
const auth = validateAuthEnvironment({ NODE_ENV: 'test', JWT_SECRET: randomBytes(32).toString('hex') });
const base = '/api/v1/monitors';

async function eventually<T>(label: string, read: () => Promise<T | undefined>, deadline = 15_000): Promise<T> {
  const expires = performance.now() + deadline;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  } while (performance.now() < expires);
  throw new Error(`Timed out waiting for ${label}.`);
}

describe('real checks pipeline with an isolated Redis queue and simulator', () => {
  const owner = randomUUID();
  const prefix = `pulse-pipeline-${randomUUID()}`;
  const simulator = createSimulatorServer(42, () => {});
  const seen: string[] = [];
  const workerClosers: Array<() => Promise<void>> = [];
  const queueConnections: Array<{ prefix: string; connection: ReturnType<typeof createChecksQueue> }> = [];
  let stopScheduler: (() => Promise<void>) | undefined;
  let pool: Pool;
  let config: ReturnType<typeof loadCheckEnvironment>;
  let monitorConfig: ReturnType<typeof validateMonitorEnvironment>;
  let producer: ReturnType<typeof createChecksQueue>;
  let origin: string;
  let api: ReturnType<typeof request>;
  let simulatorStartedAt: number;
  const cookie = `pulse_session=${signSession(auth, owner, 0)}`;

  function makeQueue(namespace: string) {
    const connection = createChecksQueue(config.redis, namespace);
    queueConnections.push({ prefix: namespace, connection });
    return connection;
  }

  beforeAll(async () => {
    config = { ...loadCheckEnvironment('pipeline'), tickMs: 100, leaseMs: 10_000, concurrency: 1, rate: 50 };
    producer = makeQueue(prefix);
    await producer.queue.waitUntilReady();
    expect(await producer.client.ping()).toBe('PONG');
    console.log('Windows application Redis client received PONG on isolated database 1.');

    pool = await createTestPool();
    await pool.query('INSERT INTO users (id, name, email, password_hash) VALUES ($1, $2, $3, $4)',
      [owner, 'Pipeline fixture', `${owner}@example.test`, 'pipeline-fixture']);

    simulator.on('request', (req) => seen.push(req.url ?? ''));
    simulator.listen(0, '127.0.0.1');
    await once(simulator, 'listening');
    simulatorStartedAt = performance.now();
    origin = `http://127.0.0.1:${(simulator.address() as AddressInfo).port}`;
    monitorConfig = validateMonitorEnvironment({ NODE_ENV: 'test', SIMULATOR_ORIGIN: origin });
    api = request(createApp({ auth, monitors: monitorConfig, getPool: async () => pool }));
  }, timeout);

  afterEach(async () => {
    const stop = stopScheduler;
    stopScheduler = undefined;
    try {
      await stop?.();
    } finally {
      await Promise.all(workerClosers.splice(0).map((close) => close()));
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
                 SELECT i.id FROM incidents i JOIN monitors m ON m.id = i.monitor_id WHERE m.user_id = $1
               )`, [owner],
            );
          }
          for (const table of ['incidents', 'check_results', 'monitor_runs']) {
            await pool.query(`DELETE FROM ${table} WHERE monitor_id IN (SELECT id FROM monitors WHERE user_id = $1)`, [owner]);
          }
          await pool.query('DELETE FROM monitors WHERE user_id = $1', [owner]);
          await pool.query('DELETE FROM users WHERE id = $1', [owner]);
        } finally {
          await pool.end();
        }
      })(),
      ...queueConnections.map(async ({ prefix: namespace, connection }) => {
        try {
          await connection.queue.obliterate({ force: true });
          let cursor = '0';
          do {
            const [next, keys] = await connection.client.scan(cursor, 'MATCH', `${namespace}:${checksQueueName}:*`, 'COUNT', 100);
            expect(keys).toEqual([]);
            cursor = next;
          } while (cursor !== '0');
        } finally {
          await connection.close();
        }
      }),
      simulator.listening ? new Promise<void>((resolve, reject) => {
        simulator.close((error) => error ? reject(error) : resolve());
      }) : Promise.resolve(),
    ]);
  }, timeout);

  async function makeMonitor(path: string, offsetMs = 3_600_000) {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO monitors (id, user_id, name, url, priority, scheduling_mode, latency_threshold_ms, next_check_at)
       VALUES ($1, $2, 'Pipeline fixture', $3, 'STANDARD', 'ADAPTIVE', 500,
         clock_timestamp() + $4 * interval '1 millisecond')`,
      [id, owner, origin + path, offsetMs],
    );
    return id;
  }

  async function startWorker(namespace = prefix, rate = config.rate) {
    const runner = startCheckWorker(pool, { ...config, rate, monitors: monitorConfig }, namespace);
    workerClosers.push(() => runner.close());
    await runner.worker.waitUntilReady();
    return runner;
  }

  async function manual(id: string) {
    return api.post(`${base}/${id}/checks`).set('Cookie', cookie).set('Origin', auth.appOrigin)
      .expect(202).expect('Retry-After', '1');
  }

  async function poll(location: string) {
    return eventually('manual check receipt', async () => {
      const response = await api.get(location).set('Cookie', cookie);
      expect([200, 202]).toContain(response.status);
      return response.status === 200 ? response.body.data : undefined;
    });
  }

  async function slot(id: string) {
    const { rows: [row] } = await pool.query<RunSlot>('SELECT * FROM monitor_runs WHERE monitor_id = $1', [id]);
    return row;
  }

  async function observation(id: string) {
    return eventually('persisted observation', async () => {
      const { rows } = await pool.query('SELECT * FROM check_results WHERE monitor_id = $1', [id]);
      expect(rows.length).toBeLessThanOrEqual(1);
      return rows[0];
    });
  }

  async function state(id: string) {
    const { rows: [row] } = await pool.query(
      'SELECT health, last_check_at, next_check_at, healthy_streak, first_failure_at FROM monitors WHERE id = $1', [id],
    );
    return row;
  }

  async function completed(jobId: string, connection = producer) {
    return eventually('BullMQ acknowledgement', async () => {
      const job = await connection.queue.getJob(jobId);
      return job && await job.isCompleted() ? job : undefined;
    });
  }

  async function waitForSimulatorRequest(path: string) {
    for await (const [req] of on(simulator, 'request', { signal: AbortSignal.timeout(6_000) })) {
      if ((req as IncomingMessage).url === path) return;
    }
  }

  it('runs a scheduled healthy check and a manual timeout through Redis and acknowledges a replay', async () => {
    const healthyPath = '/healthy?scheduled';
    const timeoutPath = '/timeout?manual';
    const scheduled = await makeMonitor(healthyPath, -100);
    await pool.query('UPDATE monitors SET healthy_streak = 9 WHERE id = $1', [scheduled]);
    const requested = await makeMonitor(timeoutPath);
    const before = await state(requested);
    const receipt = await manual(requested);
    const runId = receipt.body.data.runId;
    const location = receipt.headers.location;
    await api.get(location).set('Cookie', cookie).expect(202);

    await Promise.all([startWorker(), startWorker()]);
    stopScheduler = startScheduler(pool, config, { prefix, monitorIds: [scheduled, requested] });
    const [healthy, timedOut] = await Promise.all([observation(scheduled), poll(location)]);
    expect(healthy).toMatchObject({ kind: 'SCHEDULED', outcome: 'HEALTHY', http_status: 200 });
    expect(timedOut).toMatchObject({ runId, kind: 'MANUAL', outcome: 'FAILED', errorKind: 'TIMEOUT', httpStatus: null });
    expect(timedOut.durationMs).toBeGreaterThanOrEqual(1900);
    expect((await observation(requested)).run_id).toBe(runId);
    expect(await state(requested)).toEqual(before);
    expect(await state(scheduled)).toMatchObject({
      health: 'HEALTHY', last_check_at: healthy.finished_at, healthy_streak: 10,
      next_check_at: new Date(healthy.started_at.getTime() + 60_000),
    });
    const jobId = dispatchJobId(healthy.run_id, 1);
    const applied = await completed(jobId);
    await applied.remove();
    await producer.queue.add(checksQueueName, { runId: healthy.run_id }, { jobId });
    await completed(jobId);
    expect((await observation(scheduled)).run_id).toBe(healthy.run_id);
    expect(await state(scheduled)).toMatchObject({
      healthy_streak: 10, next_check_at: new Date(healthy.started_at.getTime() + 60_000),
    });
    expect(seen.filter((path) => path === healthyPath || path === timeoutPath).sort()).toEqual([healthyPath, timeoutPath]);
  }, timeout);

  it('lets two real workers receive the same run while only one probes and applies it', async () => {
    const duplicate = makeQueue(`${prefix}-duplicate`);
    const path = '/slow?duplicate';
    const id = await makeMonitor(path);
    const receipt = await manual(id);
    const runId = receipt.body.data.runId;
    await dispatchChecks(pool, producer.queue, { ...config, monitorIds: [id] });
    const jobId = dispatchJobId(runId, 1);
    // A second isolated queue delivers the same canonical job ID to a separate worker.
    await duplicate.queue.add(checksQueueName, { runId }, { jobId });
    await Promise.all([startWorker(), startWorker(`${prefix}-duplicate`)]);
    const result = await poll(receipt.headers.location);
    expect(result).toMatchObject({ outcome: 'DEGRADED', httpStatus: 200 });
    await Promise.all([completed(jobId), completed(jobId, duplicate)]);
    expect((await observation(id)).run_id).toBe(runId);
    expect(seen.filter((requestPath) => requestPath === path)).toHaveLength(1);
  }, timeout);

  it('shares the start-rate budget across workers with bounded per-worker concurrency', async () => {
    const namespace = `${prefix}-rate`;
    const connection = makeQueue(namespace);
    const paths = ['/healthy?rate=1', '/healthy?rate=2', '/healthy?rate=3'];
    const ids = await Promise.all(paths.map((path) => makeMonitor(path)));
    const receipts = await Promise.all(ids.map((id) => manual(id)));
    await dispatchChecks(pool, connection.queue, { ...config, monitorIds: ids });
    const workers = await Promise.all([startWorker(namespace, 1), startWorker(namespace, 1)]);
    expect(workers.map(({ worker }) => worker.concurrency)).toEqual([1, 1]);
    const jobs = await Promise.all(receipts.map(({ body }) => completed(dispatchJobId(body.data.runId, 1), connection)));
    const starts = jobs.map((job) => job.processedOn!).sort((a, b) => a - b);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(990);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(990);
    const results = await Promise.all(ids.map(observation));
    expect(results.map((result) => result.outcome)).toEqual(['HEALTHY', 'HEALTHY', 'HEALTHY']);
  }, timeout);

  it('pauses during a slow check and interrupts a live probe on worker shutdown', async () => {
    // Keep the probe in flight until the pause can invalidate its revision.
    const hanging = '/timeout?pause';
    const stopping = '/timeout?shutdown';
    const paused = await makeMonitor(hanging);
    const stopped = await makeMonitor(stopping);
    const worker = await startWorker();
    const receipt = await manual(paused);
    const pausing = waitForSimulatorRequest(hanging).then(() =>
      api.patch(`${base}/${paused}/status`).set('Cookie', cookie).set('Origin', auth.appOrigin)
        .send({ status: 'PAUSED' }).expect(200));
    await Promise.all([pausing, dispatchChecks(pool, producer.queue, { ...config, monitorIds: [paused] })]);
    const result = await poll(receipt.headers.location);
    expect(result).toMatchObject({ outcome: 'GAP', errorKind: 'INTERRUPTED', startedAt: expect.any(String) });
    expect(await state(paused)).toMatchObject({ health: 'UNKNOWN', last_check_at: null, next_check_at: null });
    expect(seen.filter((path) => path === hanging)).toHaveLength(1);

    const second = await manual(stopped);
    const stoppingWorker = waitForSimulatorRequest(stopping).then(() => worker.close());
    await Promise.all([stoppingWorker, dispatchChecks(pool, producer.queue, { ...config, monitorIds: [stopped] })]);
    expect(await poll(second.headers.location)).toMatchObject({ outcome: 'GAP', errorKind: 'INTERRUPTED' });
    expect(await state(stopped)).toMatchObject({ health: 'UNKNOWN', last_check_at: null });
    expect(await slot(stopped)).toBeUndefined();
  }, timeout);

  it('recovers failed enqueue, a lost job and an expired lease, and fences off its old worker', async () => {
    const path = '/healthy?recovery';
    const id = await makeMonitor(path, -100);
    const options = { ...config, monitorIds: [id] };
    const queue = producer.queue;
    const tick = () => dispatchChecks(pool, queue, options);
    const fail = vi.fn().mockRejectedValue(new Error('Simulated enqueue failure'));
    await expect(dispatchChecks(pool, {
      isPaused: () => queue.isPaused(), getJobCounts: (...types) => queue.getJobCounts(...types),
      getJobState: id => queue.getJobState(id), addBulk: fail,
    }, options)).rejects.toThrow('Simulated enqueue failure');
    const reserved = await slot(id);
    const runId = reserved.run_id;
    expect(reserved).toMatchObject({ state: 'PENDING', dispatch_attempt: 1 });
    expect(await queue.getJob(dispatchJobId(runId, 1))).toBeUndefined();

    const makeDispatchDue = () => pool.query(
      'UPDATE monitor_runs SET dispatch_after = clock_timestamp() WHERE monitor_id = $1', [id],
    );
    await makeDispatchDue();
    await tick();
    const lost = await queue.getJob(dispatchJobId(runId, 2));
    expect(lost).toBeDefined();
    await lost!.remove();
    await makeDispatchDue();
    await tick();
    expect(await queue.getJob(dispatchJobId(runId, 3))).toBeDefined();
    expect(await claimRun(pool, runId, 2, config.leaseMs)).toBeUndefined();
    const abandoned = await claimRun(pool, runId, 3, config.leaseMs);
    expect(abandoned).toBeDefined();
    await tick();
    expect((await slot(id)).execution_token).toBe(abandoned!.token);
    expect(await claimRun(pool, runId, 3, config.leaseMs)).toBeUndefined();
    await pool.query(
      `UPDATE monitor_runs SET started_at = clock_timestamp() - interval '2 seconds',
         lease_until = clock_timestamp() - interval '1 second' WHERE monitor_id = $1`, [id],
    );
    expect(await applyCheck(pool, runId, abandoned!.token, 'INTERRUPTED')).toBe(false);
    await tick();
    const retry = await slot(id);
    expect(retry).toMatchObject({ run_id: runId, state: 'PENDING', dispatch_attempt: 4, execution_token: null });
    expect(await applyCheck(pool, runId, abandoned!.token, 'INTERRUPTED')).toBe(false);
    expect(await slot(id)).toEqual(retry);
    await startWorker();
    const result = await observation(id);
    expect(result).toMatchObject({ run_id: runId, outcome: 'HEALTHY' });
    await completed(dispatchJobId(runId, 3));
    await completed(dispatchJobId(runId, 4));
    expect(await state(id)).toMatchObject({ health: 'HEALTHY', first_failure_at: null, healthy_streak: 1 });
    expect(seen.filter((requestPath) => requestPath === path)).toHaveLength(1);
  }, timeout);

  it('keeps an ambiguously published job waiting then active until one worker claims it', async () => {
    const namespace = `${prefix}-ambiguous`;
    const connection = makeQueue(namespace);
    const queue = connection.queue;
    const path = '/healthy?ambiguous-publish';
    const id = await makeMonitor(path, -100);
    const options = { ...config, leaseMs: 10_000, monitorIds: [id] };
    const adapter = {
      isPaused: () => queue.isPaused(), getJobCounts: (...types: Parameters<typeof queue.getJobCounts>) => queue.getJobCounts(...types),
      getJobState: (id: string) => queue.getJobState(id),
      addBulk: async (jobs: Parameters<typeof queue.addBulk>[0]) => {
        await queue.addBulk(jobs);
        throw new Error('Simulated lost publish acknowledgement');
      },
    };
    await expect(dispatchChecks(pool, adapter, options)).rejects.toThrow('Simulated lost publish acknowledgement');
    const initial = await slot(id);
    const jobId = dispatchJobId(initial.run_id, 1);
    const nextRetry = async () => {
      const { rows: [row] } = await pool.query<{ dispatch_after: Date }>(
        'SELECT dispatch_after FROM monitor_runs WHERE monitor_id = $1', [id],
      );
      return new Date(+row.dispatch_after + 1);
    };
    expect(await queue.getJobState(jobId)).toBe('waiting');
    await dispatchChecks(pool, { ...adapter, getJobState: async () => { throw new Error('Temporary lookup failure'); } },
      options, await nextRetry());
    await dispatchChecks(pool, queue, options, await nextRetry());
    expect(await queue.getJobState(jobId)).toBe('waiting');
    expect((await slot(id)).dispatch_attempt).toBe(1);

    let release!: () => void;
    const readyToClaim = new Promise<void>(resolve => { release = resolve; });
    const worker = new Worker<CheckJob>(checksQueueName, async job => {
      await readyToClaim;
      await processCheckJob(pool, job, options.leaseMs, monitorConfig, new AbortController().signal);
    }, { prefix: namespace, connection: checksConnection(config.redis, true), concurrency: 1 });
    worker.on('error', () => {});
    workerClosers.push(async () => { release(); await worker.close(); });
    await eventually('original attempt active before claim', async () => await queue.getJobState(jobId) === 'active' || undefined);
    await dispatchChecks(pool, queue, options, await nextRetry());
    await dispatchChecks(pool, queue, options, await nextRetry());
    expect(await queue.getJobState(jobId)).toBe('active');
    expect((await slot(id)).dispatch_attempt).toBe(1);
    expect(await queue.getJob(dispatchJobId(initial.run_id, 2))).toBeUndefined();
    release();
    expect(await observation(id)).toMatchObject({ run_id: initial.run_id, outcome: 'HEALTHY' });
    await completed(jobId, connection);
    expect(Boolean(await claimRun(pool, initial.run_id, 1, options.leaseMs))).toBe(false);
    expect(seen.filter(requestPath => requestPath === path)).toHaveLength(1);
  }, timeout);

  it('expires an abandoned pending slot even while the original queue entry is waiting', async () => {
    const connection = makeQueue(`${prefix}-pending-expiry`);
    const { queue } = connection;
    const path = '/failure?pending-expiry';
    const id = await makeMonitor(path, -100);
    const options = { ...config, monitorIds: [id] };
    await dispatchChecks(pool, queue, options);
    const pending = await slot(id);
    const jobId = dispatchJobId(pending.run_id, 1);
    expect(await queue.getJobState(jobId)).toBe('waiting');
    await dispatchChecks(pool, queue, options, new Date(+pending.scheduled_at + 30_001));
    expect(await observation(id)).toMatchObject({ run_id: pending.run_id, outcome: 'GAP', error_kind: 'MISSED', started_at: null });
    expect(await slot(id)).toBeUndefined();
    expect(Boolean(await claimRun(pool, pending.run_id, 1, options.leaseMs))).toBe(false);
    expect(await queue.getJob(dispatchJobId(pending.run_id, 2))).toBeUndefined();
    expect(seen).not.toContain(path);
  }, timeout);

  it.each(['control', 'ranked'] as const)('orders contended %s jobs with the same cap and recovers a lost job', async arm => {
    const namespace = `${prefix}-order-${arm}`;
    const connection = makeQueue(namespace);
    const { queue } = connection;
    const blocker = randomUUID();
    const blockerId = dispatchJobId(blocker, 1);
    const first = { name: checksQueueName, data: { runId: blocker }, opts: { jobId: blockerId } };
    await queue.addBulk([arm === 'ranked' ? rankJob(first, 0) : first]);
    let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const entered: string[] = [];
    const worker = new Worker<CheckJob>(checksQueueName, async job => {
      if (job.data.runId === blocker) return gate;
      entered.push(job.id!);
      await processCheckJob(pool, job, 10_000, monitorConfig, new AbortController().signal);
    }, { prefix: namespace, connection: checksConnection(config.redis, true), concurrency: 1 });
    worker.on('error', () => {});
    workerClosers.push(async () => { unblock(); await worker.close(); });
    await eventually('active blocking job', async () => await queue.getJobState(blockerId) === 'active' || undefined);

    const fixture = await Promise.all(['lost', 'old-low', 'aged', 'critical', 'standard', 'overflow'].map(label =>
      makeMonitor(`/healthy?order-${arm}-${label}`, -100)));
    const queueFor = (rank: number) => ({
      isPaused: () => queue.isPaused(), getJobState: (id: string) => queue.getJobState(id),
      getJobCounts: (...types: Parameters<typeof queue.getJobCounts>) => queue.getJobCounts(...withPrioritized(types)),
      addBulk: (jobs: Parameters<typeof queue.addBulk>[0]) => queue.addBulk(arm === 'ranked' ? jobs.map(job => rankJob(job, rank)) : jobs),
    });
    const tick = (id: string, rank: number, rate = 3) =>
      dispatchChecks(pool, queueFor(rank), { ...config, rate, leaseMs: 10_000, monitorIds: [id] });
    for (const [index, rank] of [0, 0, 2, 2, 1, 2].entries()) await tick(fixture[index], rank);
    expect(await slot(fixture[5])).toBeUndefined();
    const counts = await queueFor(0).getJobCounts('waiting', 'active', 'delayed');
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(6);
    expect(counts.prioritized).toBe(arm === 'ranked' ? 5 : 0);
    const slots = await Promise.all(fixture.slice(0, 5).map(slot));
    const [lost, low, aged, critical, standard] = slots.map(s => dispatchJobId(s.run_id, 1));
    const eligible = (id: string) => pool.query('UPDATE monitor_runs SET dispatch_after = clock_timestamp() WHERE monitor_id = $1', [id]);
    await eligible(fixture[2]);
    await tick(fixture[2], 2, 4);
    expect((await slot(fixture[2])).dispatch_attempt).toBe(1);
    await (await queue.getJob(lost))!.remove();
    await eligible(fixture[0]);
    await tick(fixture[0], 0);
    expect((await slot(fixture[0])).dispatch_attempt).toBe(2);
    const recovered = dispatchJobId(slots[0].run_id, 2);

    unblock();
    const order = arm === 'ranked' ? [aged, critical, standard, low, recovered] : [low, aged, critical, standard, recovered];
    await Promise.all(order.map(id => completed(id, connection)));
    expect(entered).toEqual(order);
    for (const [index, monitor] of fixture.slice(0, 5).entries()) {
      expect(await observation(monitor)).toMatchObject({ run_id: slots[index].run_id, outcome: 'HEALTHY' });
    }
  }, timeout);

  it('records a single gap for work that expired outside its useful window', async () => {
    const path = '/failure?expired';
    const id = await makeMonitor(path, -120_000);
    const options = { ...config, monitorIds: [id] };
    await pool.query("UPDATE monitors SET health = 'HEALTHY' WHERE id = $1", [id]);
    await dispatchChecks(pool, producer.queue, options);
    await dispatchChecks(pool, producer.queue, options);
    await dispatchChecks(pool, producer.queue, options);
    const result = await observation(id);
    expect(result).toMatchObject({ started_at: null, outcome: 'GAP', error_kind: 'MISSED' });
    expect((await state(id)).next_check_at.getTime()).toBeGreaterThan(Date.now());
    expect(await state(id)).toMatchObject({ health: 'HEALTHY', last_check_at: null, first_failure_at: null });
    expect(await slot(id)).toBeUndefined();
    expect(seen).not.toContain(path);

    const abandoned = await makeMonitor('/failure?abandoned', -100);
    const interrupted = await makeMonitor('/failure?manual-expiry');
    const manualBefore = await state(interrupted);
    const receipt = await manual(interrupted);
    const expiredOptions = { ...config, monitorIds: [abandoned, interrupted] };
    await dispatchChecks(pool, producer.queue, expiredOptions);
    const abandonedSlot = await slot(abandoned);
    const claim = await claimRun(pool, abandonedSlot.run_id, abandonedSlot.dispatch_attempt, config.leaseMs);
    expect(claim).toBeDefined();
    await pool.query(
      `UPDATE monitor_runs SET scheduled_at = clock_timestamp() - interval '125 seconds',
         started_at = clock_timestamp() - interval '30 seconds', lease_until = clock_timestamp() - interval '20 seconds'
       WHERE monitor_id = $1`, [abandoned],
    );
    await pool.query(
      "UPDATE monitor_runs SET scheduled_at = clock_timestamp() - interval '20 seconds' WHERE monitor_id = $1",
      [interrupted],
    );
    await dispatchChecks(pool, producer.queue, expiredOptions);
    expect(await observation(abandoned)).toMatchObject({ outcome: 'GAP', error_kind: 'WORKER_LOST' });
    expect(await poll(receipt.headers.location)).toMatchObject({ outcome: 'GAP', errorKind: 'INTERRUPTED' });
    expect(await state(interrupted)).toEqual(manualBefore);
    expect(await state(abandoned)).toMatchObject({ health: 'UNKNOWN', last_check_at: null, first_failure_at: null });
    expect(await slot(abandoned)).toBeUndefined();
    expect(await slot(interrupted)).toBeUndefined();
    expect(seen).not.toContain('/failure?abandoned');
    expect(seen).not.toContain('/failure?manual-expiry');
  }, timeout);

  it('dispatches an aged low-tier job through the last Redis slot under contention', async () => {
    const namespace = `${prefix}-contention`;
    const connection = makeQueue(namespace);
    const lowPath = '/healthy?contention=low';
    const criticalPath = '/healthy?contention=critical';
    const [low, critical] = await Promise.all([makeMonitor(lowPath), makeMonitor(criticalPath)]);
    const { rows: [{ now }] } = await pool.query<{ now: Date }>('SELECT clock_timestamp() AS now');
    await pool.query(
      `UPDATE monitors SET priority = CASE WHEN id = $1 THEN 'LOW' ELSE 'CRITICAL' END,
         healthy_streak = CASE WHEN id = $1 THEN 9 ELSE 0 END,
         next_check_at = CASE WHEN id = $1 THEN $3::timestamptz - interval '10 seconds' ELSE $3 END
       WHERE id IN ($1, $2)`, [low, critical, now],
    );

    const placeholderRun = randomUUID();
    const blocker = await connection.queue.add(checksQueueName, { runId: placeholderRun }, {
      jobId: dispatchJobId(placeholderRun, 1),
    });
    const options = { ...config, rate: 1, priorityAgingMs: 5000, monitorIds: [low, critical] };
    await dispatchChecks(pool, connection.queue, options, now);
    const winner = await slot(low);
    expect(winner).toMatchObject({ state: 'PENDING', dispatch_attempt: 1 });
    expect(await slot(critical)).toBeUndefined();
    expect((await connection.queue.getWaiting()).map(({ data }) => data.runId)).toEqual([placeholderRun, winner.run_id]);

    await blocker.remove();
    await startWorker(namespace, 1);
    const lowResult = await observation(low);
    await completed(dispatchJobId(winner.run_id, 1), connection);
    expect(lowResult).toMatchObject({ outcome: 'HEALTHY', run_id: winner.run_id });
    expect(await state(low)).toMatchObject({
      healthy_streak: 10, next_check_at: new Date(lowResult.started_at.getTime() + 120_000),
    });

    await pool.query('UPDATE monitors SET next_check_at = clock_timestamp() WHERE id = $1', [critical]);
    await dispatchChecks(pool, connection.queue, options);
    const criticalResult = await observation(critical);
    await completed(dispatchJobId(criticalResult.run_id, 1), connection);
    expect(criticalResult.outcome).toBe('HEALTHY');
    expect(await state(critical)).toMatchObject({
      healthy_streak: 1, next_check_at: new Date(criticalResult.started_at.getTime() + 5000),
    });
    const queueDelayMs = {
      LOW: lowResult.started_at.getTime() - lowResult.scheduled_at.getTime(),
      CRITICAL: criticalResult.started_at.getTime() - criticalResult.scheduled_at.getTime(),
    };
    expect(queueDelayMs.LOW).toBeGreaterThanOrEqual(10_000);
    expect(queueDelayMs.CRITICAL).toBeGreaterThanOrEqual(0);
    expect(seen.filter((path) => path === lowPath || path === criticalPath)).toEqual([lowPath, criticalPath]);
  }, timeout);

  it('opens and resolves one incident through the simulator, scheduler, Redis and worker', async () => {
    const path = '/recovery?incident';
    const id = await makeMonitor(path);
    const options = { ...config, monitorIds: [id] };
    const clock = vi.spyOn(performance, 'now');
    let elapsedMs = 10_000;
    function advanceSimulator(request: IncomingMessage) {
      // The simulator reads its elapsed clock synchronously in the next request listener.
      if (request.url === path) clock.mockReturnValueOnce(simulatorStartedAt + elapsedMs);
    }
    simulator.prependListener('request', advanceSimulator);
    try {
      await startWorker();
      const expected = [
        ['FAILED', 'SUSPECTED'], ['FAILED', 'DOWN'], ['HEALTHY', 'RECOVERING'], ['HEALTHY', 'HEALTHY'],
      ];
      const runIds: string[] = [];
      for (const [outcome, health] of expected) {
        elapsedMs = outcome === 'FAILED' ? 10_000 : 40_000;
        await pool.query('UPDATE monitors SET next_check_at = clock_timestamp() WHERE id = $1', [id]);
        await dispatchChecks(pool, producer.queue, options);
        const result = await eventually('incident observation', async () => {
          const { rows: [row] } = await pool.query(
            'SELECT * FROM check_results WHERE monitor_id = $1 AND NOT (run_id = ANY($2::uuid[]))',
            [id, runIds],
          );
          return row;
        });
        runIds.push(result.run_id);
        await completed(dispatchJobId(result.run_id, 1));
        expect(result.outcome).toBe(outcome);
        const interval = health === 'SUSPECTED' ? 5_000 : 30_000;
        const anchor = health === 'SUSPECTED' ? result.finished_at : result.started_at;
        expect(await state(id)).toMatchObject({ health, next_check_at: new Date(anchor.getTime() + interval) });
      }

      const incidents = '/api/v1/incidents';
      const list = await api.get(`${incidents}?monitorId=${id}`).set('Cookie', cookie).expect(200);
      expect(list.body.data).toEqual([expect.objectContaining({ state: 'RESOLVED', cause: 'HTTP_STATUS' })]);
      const incidentId = list.body.data[0].id;
      const detail = await api.get(`${incidents}/${incidentId}`).set('Cookie', cookie).expect(200);
      expect(detail.body.data.events).toEqual([
        expect.objectContaining({ eventType: 'OPENED', runId: runIds[1] }),
        expect.objectContaining({ eventType: 'RECOVERING', runId: runIds[2] }),
        expect.objectContaining({ eventType: 'RESOLVED', runId: runIds[3] }),
      ]);
      const { rows } = await pool.query(
        'SELECT event_type, state, attempts FROM notifications WHERE incident_id = $1 ORDER BY created_at, id', [incidentId],
      );
      expect(rows).toEqual([
        { event_type: 'OPENED', state: 'PENDING', attempts: 0 },
        { event_type: 'RESOLVED', state: 'PENDING', attempts: 0 },
      ]);
      expect(seen.filter((requestPath) => requestPath === path)).toHaveLength(4);
    } finally {
      simulator.off('request', advanceSimulator);
      clock.mockRestore();
    }
  }, timeout);
});
