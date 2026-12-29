import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { validateCheckEnvironment } from '../../src/config/env.js';
import { dispatchJobId, readDispatchAttempt } from '../../src/queues/index.js';
import { dispatchChecks } from '../../src/scheduling/dispatch.js';
import { nextFixedDueAt } from '../../src/scheduling/policy.js';

describe('fixed schedule', () => {
  it('uses actual start and skips every elapsed interval, including an exact boundary', () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const at = (ms: number) => new Date(start.getTime() + ms);
    expect(nextFixedDueAt('CRITICAL', start, at(2000))).toEqual(at(5000));
    expect(nextFixedDueAt('CRITICAL', start, at(20_000))).toEqual(at(25_000));
    expect(nextFixedDueAt('STANDARD', start, at(31_000))).toEqual(at(60_000));
    expect(nextFixedDueAt('LOW', start, at(5000))).toEqual(at(60_000));
  });
});

describe('checks queue settings', () => {
  it('requires a separate local test database and does not fall back to the default', () => {
    const test = 'redis://127.0.0.1:6379/1';
    expect(validateCheckEnvironment({ TEST_REDIS_URL: test }, 'pipeline').redis.db).toBe(1);
    expect(() => validateCheckEnvironment({}, 'pipeline')).toThrow(/TEST_REDIS_URL/);
    expect(() => validateCheckEnvironment({ TEST_REDIS_URL: 'redis://localhost:6379/0' }, 'pipeline')).toThrow(/database 1/);
    expect(() => validateCheckEnvironment({ TEST_REDIS_URL: test, REDIS_URL: 'redis://localhost:6379/1' }, 'pipeline'))
      .toThrow(/separate/);
    expect(() => validateCheckEnvironment({ TEST_REDIS_URL: 'redis://example.test:6379/1' }, 'pipeline'))
      .toThrow(/loopback/);
  });

  it('rejects unsafe lease, rate and concurrency values', () => {
    expect(() => validateCheckEnvironment({ CHECK_LEASE_MS: '2999' }, 'worker')).toThrow(/CHECK_LEASE_MS/);
    expect(() => validateCheckEnvironment({ CHECK_RATE_PER_SECOND: '0' }, 'scheduler')).toThrow(/CHECK_RATE_PER_SECOND/);
    expect(() => validateCheckEnvironment({ CHECK_CONCURRENCY: '1.5' }, 'worker')).toThrow(/CHECK_CONCURRENCY/);
  });

  it('validates priority aging only for processes that run the scheduler', () => {
    expect(validateCheckEnvironment({}, 'scheduler').priorityAgingMs).toBe(5000);
    expect(validateCheckEnvironment({ PRIORITY_AGING_MS: '2500' }, 'scheduler').priorityAgingMs).toBe(2500);
    for (const invalid of ['0', '-1', '1.5']) {
      expect(() => validateCheckEnvironment({ PRIORITY_AGING_MS: invalid }, 'scheduler')).toThrow(/PRIORITY_AGING_MS/);
    }
    expect(() => validateCheckEnvironment({ PRIORITY_AGING_MS: 'invalid' }, 'worker')).not.toThrow();
  });

  it('accepts only the canonical positive dispatch generation for a run', () => {
    const runId = randomUUID();
    expect(dispatchJobId(runId, 2)).toBe(`${runId}-2`);
    expect(readDispatchAttempt(runId, dispatchJobId(runId, 2))).toBe(2);
    for (const id of [undefined, `${runId}-02`, `${runId}-0`, `${runId}:2`, `${randomUUID()}-2`]) {
      expect(readDispatchAttempt(runId, id)).toBeUndefined();
    }
  });
});

describe('dispatch', () => {
  function pendingSlot() {
    const monitorId = randomUUID();
    const runId = randomUUID();
    let now = 0;
    let after = 0;
    let attempt = 0;
    let inTransaction = false;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === 'BEGIN') inTransaction = true;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false;
      if (sql.includes('SELECT clock_timestamp() AS now')) return { rows: [{ now: new Date(now) }] };
      if (sql.includes('SELECT m.id, r.run_id')) return { rows: now >= after ? [{ id: monitorId, run_id: runId }] : [] };
      if (sql.includes('INSERT INTO monitor_runs AS slot')) {
        attempt += 1;
        after = now + Number(params?.[3]);
        return { rows: [{ monitor_id: monitorId, run_id: runId, dispatch_attempt: attempt }] };
      }
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    const queue = {
      isPaused: vi.fn(async () => false),
      getJobCounts: vi.fn(async () => ({ waiting: 0 })),
      addBulk: vi.fn(async () => {
        expect(inTransaction).toBe(false);
        return [];
      }),
    };
    const tick = () => dispatchChecks(pool, queue, { leaseMs: 6000, rate: 10, priorityAgingMs: 5000 });
    return { tick, runId, queue, query, advance: (ms: number) => { now += ms; } };
  }

  it('commits before enqueue and only redelivers after the reconciliation deadline', async () => {
    const { tick, queue, runId, advance } = pendingSlot();
    queue.addBulk.mockRejectedValueOnce(new Error('Redis unavailable'));
    await expect(tick()).rejects.toThrow('Redis unavailable');
    advance(1999);
    await tick();
    expect(queue.addBulk).toHaveBeenCalledTimes(1);
    advance(1);
    await tick();
    expect(queue.addBulk.mock.calls).toEqual([1, 2].map((attempt) => [[{
      name: 'checks', data: { runId }, opts: { jobId: dispatchJobId(runId, attempt) },
    }]]));
  });

  it('reconciles leases even when a full queue prevents new reservations', async () => {
    const { tick, queue, query } = pendingSlot();
    queue.getJobCounts.mockResolvedValue({ waiting: 20 });
    await tick();
    expect(query.mock.calls.some(([sql]) => sql.includes('r.lease_until <='))).toBe(true);
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO monitor_runs'))).toBe(false);
    expect(queue.addBulk).not.toHaveBeenCalled();
  });

  it('applies the remaining queue budget before reservation and restores selection order after the write', async () => {
    const first = { id: randomUUID(), run_id: null };
    const second = { id: randomUUID(), run_id: randomUUID() };
    const now = new Date('2026-01-01T00:00:00Z');
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('SELECT clock_timestamp() AS now')) return { rows: [{ now }] };
      if (sql.includes('SELECT m.id, r.run_id')) {
        expect(sql).toMatch(/ORDER BY [\s\S]+ DESC, COALESCE\(r.scheduled_at, m.next_check_at\), m.id LIMIT/);
        expect(params?.slice(2)).toEqual([now, 5000, 2]);
        return { rows: [first, second] };
      }
      if (sql.includes('INSERT INTO monitor_runs AS slot')) {
        const runIds = params?.[5] as string[];
        return { rows: [
          { monitor_id: second.id, run_id: second.run_id, dispatch_attempt: 3 },
          { monitor_id: first.id, run_id: runIds[0], dispatch_attempt: 1 },
        ] };
      }
      return { rows: [] };
    });
    const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
    const addBulk = vi.fn(async () => []);
    await dispatchChecks(pool, {
      isPaused: async () => false, getJobCounts: async () => ({ waiting: 17, active: 1 }), addBulk,
    }, { leaseMs: 6000, rate: 10, priorityAgingMs: 5000 });
    const [firstRunId] = query.mock.calls.find(([sql]) => sql.includes('INSERT INTO monitor_runs AS slot'))![1]![5] as string[];
    expect(addBulk).toHaveBeenCalledExactlyOnceWith([
      { name: 'checks', data: { runId: firstRunId }, opts: { jobId: dispatchJobId(firstRunId, 1) } },
      { name: 'checks', data: { runId: second.run_id }, opts: { jobId: dispatchJobId(second.run_id, 3) } },
    ]);
  });
});
