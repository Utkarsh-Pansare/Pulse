import { describe, expect, it } from 'vitest';
import { scheduleObservation } from '../src/scheduling/policy.js';
import { compare, contentionFixture, dueRank, singleFailureFixture } from './compare.js';
import { distribution, matchEpisodes, percentile, savings, type Confirmation } from './metrics.js';
import { buildWorkload, failsAt, inWindow, model, smokeSubset, tiers, type Episode } from './workload.js';

const episode: Episode = { id: 'ep-1', monitorId: 'a', tier: 'CRITICAL', length: 'sustained', onsetMs: 10, endMs: 40 };
const incident: Confirmation = { id: 'i-1', monitorId: 'a', tier: 'CRITICAL', firstFailedProbeMs: 10,
  firstFailureMs: 11, confirmedMs: 20, resolvedMs: null };

describe('seeded scheduling comparison', () => {
  it('repeats identical data and freezes the disjoint workload before comparing', () => {
    const first = compare(42);
    expect(compare(42)).toEqual(first);
    expect(buildWorkload(43)).not.toEqual(first.workload);
    expect(first.workload.mix).toEqual({ CRITICAL: 5, STANDARD: 35, LOW: 60 });
    expect(first.workload.targets).toHaveLength(100);
    expect(smokeSubset(first.workload).map(({ tier }) => tier)).toEqual(tiers);
    expect(Object.isFrozen(first.workload.episodes)).toBe(true);
    expect(first.workload.episodes.filter((ep) => ep.tier === 'CRITICAL' && ep.length === 'sustained')).toHaveLength(20);
    for (const ep of first.workload.episodes) {
      expect(ep.endMs).toBeLessThan(model.windowMs - 120_000);
      expect(first.workload.episodes.filter((other) => other.monitorId === ep.monitorId &&
        other.onsetMs < ep.endMs && ep.onsetMs < other.endMs)).toHaveLength(1);
    }
    for (const warm of first.warmup) expect(warm.minLowStreak).toBeGreaterThanOrEqual(10);
    for (const result of first.runs) {
      expect(result.window).toEqual({ fromMs: model.warmupMs, toMs: model.warmupMs + model.windowMs });
      expect(result.total.attempts).toBe(result.byTier.reduce((sum, tier) => sum + tier.attempts, 0));
    }
  });

  it('reuses the tenth-healthy transition without shortening the Critical baseline', () => {
    const input = { mode: 'ADAPTIVE', healthyStreak: 9, confirmFailure: false, incident: 'NONE', outcome: 'HEALTHY',
      startedAt: new Date(1_000), finishedAt: new Date(1_200), now: new Date(1_200) } as const;
    expect(scheduleObservation({ ...input, priority: 'LOW', healthyStreak: 8 }).nextCheckAt.getTime()).toBe(61_000);
    expect(scheduleObservation({ ...input, priority: 'LOW' })).toEqual({ healthyStreak: 10, nextCheckAt: new Date(121_000) });
    expect(scheduleObservation({ ...input, priority: 'CRITICAL' }).nextCheckAt.getTime()).toBe(6_000);
    expect(scheduleObservation({ ...input, priority: 'LOW', confirmFailure: true, outcome: 'FAILED' }).nextCheckAt.getTime()).toBe(11_200);
    expect(singleFailureFixture()).toEqual({ failedChecks: 1, completions: 2, opened: 0 });
  });

  it('shows deadline tie-breaking in FIXED and the Priority aging threshold', () => {
    const fixture = contentionFixture();
    expect(fixture.slots).toBe(1);
    expect(fixture.fixed).toEqual(['LOW', 'STANDARD', 'CRITICAL']);
    expect(fixture.priority).toEqual(['CRITICAL', 'STANDARD', 'LOW']);
    expect(fixture.beforeFullAge).toEqual(['CRITICAL', 'LOW']);
    expect(fixture.atFullAge).toEqual(['LOW', 'CRITICAL']);
    expect(dueRank('PRIORITY', 'LOW', 5_000, 5_000)).toBe(1);
    expect(dueRank('ADAPTIVE', 'LOW', 50_000, 5_000)).toBe(2);
  });
});

describe('offline metrics', () => {
  it('includes onset and excludes outage and measurement ends', () => {
    expect([9, 10, 39, 40].map((time) => failsAt([episode], time))).toEqual([false, true, true, false]);
    expect([0, 200, 500].map((time) => inWindow(time, 200, 500))).toEqual([false, true, false]);
    const crossing = matchEpisodes([episode], [{ ...incident, firstFailedProbeMs: 39, firstFailureMs: 41, confirmedMs: 45 }]);
    expect(crossing.perEpisode[0]).toMatchObject({ missed: false, late: true, delayMs: 35 });
  });

  it('counts a confirmation once, reports an extra incident, and cannot credit an open incident twice', () => {
    const later = { ...episode, id: 'ep-2', onsetMs: 50, endMs: 80 };
    const duplicate = { ...incident, id: 'i-2', confirmedMs: 30 };
    const result = matchEpisodes([episode, later], [duplicate, incident, incident]);
    expect(result.total).toMatchObject({ injected: 2, detected: 1, missed: 1, late: 0, falseAlarms: 1 });
    expect(result.unmatched).toMatchObject([{ id: duplicate.id, reason: 'duplicate_episode' }]);
    expect(result.perEpisode[1]).toMatchObject({ missed: true, delayMs: null, incident: null });
  });

  it('reports late and unmatched detections separately, with nearest-rank p95 over matches', () => {
    const late = { ...incident, confirmedMs: episode.endMs };
    const outside = { ...incident, id: 'outside', firstFailedProbeMs: episode.endMs, confirmedMs: 50 };
    const result = matchEpisodes([episode], [late, outside]);
    expect(result.total).toMatchObject({ detected: 1, missed: 0, late: 1, falseAlarms: 1,
      delay: { p95Ms: 30, samples: 1 } });
    expect(result.unmatched[0].reason).toBe('outside_episode');
    expect(percentile([100, ...Array.from({ length: 19 }, (_, index) => index + 1)], 95)).toBe(19);
  });

  it('retains zero, unavailable data, and negative savings', () => {
    expect(distribution([])).toEqual({ samples: 0, p50Ms: null, p95Ms: null, maxMs: null });
    expect(percentile([0], 95)).toBe(0);
    expect(matchEpisodes([episode], []).total.delay.p95Ms).toBeNull();
    expect(savings(0, 10)).toBeNull();
    expect(savings(40, 20)).toBe(50);
    expect(savings(20, 25)).toBe(-25);
    expect(savings(60, 45)).toBe(25);
  });
});
