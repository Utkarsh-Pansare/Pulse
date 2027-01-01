import { describe, expect, it } from 'vitest';
import { inputs, plan } from './live.js';
import { distribution } from './metrics.js';
import { budgetAllows, capacityCases, checkIsolation, defaultCases, detect, limits, resumable, summarize,
  type Attempt, type Episode } from './live-metrics.js';

const config = defaultCases[0];
const attempt = {
  config, status: 'complete', cleanup: { afterRows: 0, afterKeys: 0 },
  targets: [{ id: 'critical-01', tier: 'CRITICAL', initialDueMs: 0 }],
  probes: [['critical-01', 9, 200], ['critical-01', 10, 200], ['critical-01', 20, 200]],
  checks: [['critical-01', 4, 8, 10, 'HEALTHY', null, 2, 2], ['critical-01', 6, null, 19, 'GAP', 'MISSED', null, null],
    ['critical-01', 7, 18, 20, 'HEALTHY', null, 3, 2]], samples: [],
} as unknown as Attempt;

describe('live benchmark planning and guardrails', () => {
  it('keeps seeded inputs identical and keeps capacity outside the 42-minute default plan', () => {
    expect(plan(defaultCases).scheduledMinutesUpper).toBe(42);
    expect(defaultCases.map(item => item.workers)).toEqual([1, 2, 4, 1, 1]);
    expect(inputs(config)).toEqual(inputs(defaultCases.at(-1)!));
    expect(capacityCases.map(item => inputs(item).length)).toEqual([200, 500, 1000]);
    expect(defaultCases.find(item => item.id === 'detection')?.count).toBe(5);
  });
  it('refuses wrong databases, Redis databases, non-loopback origins, and incomplete scopes', () => {
    const scope = { database: 'pulse_test', redisDb: 1, redisHost: '127.0.0.1', origin: 'http://127.0.0.1:4000',
      ids: ['a', 'b'], matches: 2, expected: 2, beforeRows: 0, beforeKeys: 0 };
    expect(() => checkIsolation(scope)).not.toThrow();
    for (const changed of [{ database: 'pulse_dev' }, { redisDb: 0 }, { redisHost: 'example.test' },
      { origin: 'http://example.test:4000' }, { ids: ['a', 'a'] }, { matches: 1 }, { beforeKeys: 1 }]) {
      expect(() => checkIsolation({ ...scope, ...changed })).toThrow();
    }
  });
  it('reserves cleanup time and refuses the next permit at the cap', () => {
    expect(budgetAllows(limits.liveMs - limits.cleanupReserveMs - 1, limits.probes - 1)).toBe(true);
    expect(budgetAllows(limits.liveMs - limits.cleanupReserveMs, 1)).toBe(false);
    expect(budgetAllows(1, limits.probes)).toBe(false);
  });
  it('resumes only matching completed and cleaned cases', () => {
    expect(resumable(attempt, config)).toBe(true);
    expect(resumable({ ...attempt, status: 'interrupted' }, config)).toBe(false);
    expect(resumable({ ...attempt, cleanup: { ...attempt.cleanup, afterKeys: 2 } }, config)).toBe(false);
    expect(resumable(attempt, { ...config, workers: 2 })).toBe(false);
  });
});

describe('live aggregation', () => {
  it('keeps arrivals and completions in their own half-open windows and excludes gaps from throughput', () => {
    const row = summarize(attempt, { fromMs: 10, toMs: 20, label: 'scaling' });
    expect(row).toMatchObject({ starts: 1, completed: 1, gaps: 1, persistedRows: 2, through: 100 });
    expect(row.byTier[0].dueToStart).toEqual({ samples: 1, p50Ms: 11, p95Ms: 11, maxMs: 11 });
    expect(row.byTier[1].dueToStart.p95Ms).toBeNull();
    expect(distribution(Array.from({ length: 20 }, (_, index) => index + 1)).p95Ms).toBe(19);
  });
  it('matches one committed visibility sample per outage and exposes incomplete episodes and false alarms', () => {
    const ep = { id: 'a', target: 't', offsetMs: 0, onsetMs: 5, endMs: 40 };
    const episodes: Episode[] = [ep, { ...ep, id: 'b', onsetMs: 50, endMs: 85 }, { ...ep, id: 'c', onsetMs: 90, endMs: null }];
    const incident = { id: '1', target: 't', firstFailureMs: 5, firstVisibleMs: 40, resolvedVisibleMs: 63 };
    const result = detect(episodes, [incident, { ...incident, id: '2', firstFailureMs: 40 }]);
    expect(result).toMatchObject({ injected: 3, detected: 1, missed: 1, incomplete: 1, late: 1, bound: { p95Ms: 35 } });
    expect(result.falseAlarms.map(i => i.id)).toEqual(['2']);
    expect(detect([], []).bound.p95Ms).toBeNull();
  });
});
