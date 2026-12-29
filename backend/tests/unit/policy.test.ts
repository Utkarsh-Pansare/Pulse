import { describe, expect, it } from 'vitest';
import { scheduleObservation } from '../../src/scheduling/policy.js';

const origin = Date.parse('2026-01-01T00:00:00Z');
const at = (ms: number) => new Date(origin + ms);

function schedule(overrides: Partial<Parameters<typeof scheduleObservation>[0]> = {}) {
  return scheduleObservation({
    mode: 'ADAPTIVE', priority: 'STANDARD', outcome: 'HEALTHY', healthyStreak: 9, incident: 'NONE',
    confirmFailure: false, startedAt: at(4_000), finishedAt: at(6_000), now: at(6_100),
    ...overrides,
  });
}

describe('scheduled observation policy', () => {
  it('counts the current success and extends standard checks on the tenth healthy result', () => {
    const ninth = schedule({ healthyStreak: 8 });
    expect(ninth).toEqual({ healthyStreak: 9, nextCheckAt: at(34_000) });
    const tenth = schedule({ healthyStreak: ninth.healthyStreak, startedAt: at(34_000), finishedAt: at(34_200), now: at(34_300) });
    expect(tenth).toEqual({ healthyStreak: 10, nextCheckAt: at(94_000) });
    expect(schedule({ healthyStreak: 10 })).toMatchObject({ healthyStreak: 11, nextCheckAt: at(64_000) });
  });

  it.each([['LOW', 124_000], ['CRITICAL', 9_000]] as const)('uses the %s stable interval', (priority, due) => {
    expect(schedule({ priority }).nextCheckAt).toEqual(at(due));
  });

  it.each(['FIXED', 'PRIORITY'] as const)('keeps the %s baseline after stability', (mode) => {
    expect(schedule({ mode, healthyStreak: 10 })).toMatchObject({ healthyStreak: 11, nextCheckAt: at(34_000) });
  });

  it('returns to the normal interval after a degraded success', () => {
    expect(schedule({ healthyStreak: 15, outcome: 'DEGRADED' })).toEqual({
      healthyStreak: 0, nextCheckAt: at(34_000),
    });
    expect(schedule({ healthyStreak: 0 }).healthyStreak).toBe(1);
  });

  it.each(['FIXED', 'PRIORITY', 'ADAPTIVE'] as const)('schedules one finish-anchored confirmation in %s', (mode) => {
    const failure = schedule({ mode, priority: 'CRITICAL', outcome: 'FAILED', confirmFailure: true });
    expect(failure).toEqual({ healthyStreak: 0, nextCheckAt: at(8_000) });
    const confirmation = schedule({
      mode, priority: 'CRITICAL', outcome: 'FAILED', healthyStreak: 0, incident: 'OPEN',
      startedAt: at(8_000), finishedAt: at(10_000), now: at(10_100),
    });
    expect(confirmation).toEqual({ healthyStreak: 0, nextCheckAt: at(13_000) });
  });

  it('uses tier-specific confirmation delays and makes an overdue confirmation immediately eligible', () => {
    expect(schedule({ outcome: 'FAILED', confirmFailure: true }).nextCheckAt).toEqual(at(11_000));
    expect(schedule({ priority: 'LOW', outcome: 'FAILED', confirmFailure: true }).nextCheckAt).toEqual(at(16_000));
    expect(schedule({ priority: 'CRITICAL', outcome: 'FAILED', confirmFailure: true, now: at(10_000) }).nextCheckAt).toEqual(at(10_000));
  });

  it('skips elapsed regular intervals without changing the actual-start anchor', () => {
    expect(schedule({ now: at(124_000) }).nextCheckAt).toEqual(at(184_000));
    expect(schedule({ mode: 'FIXED', now: at(35_000) }).nextCheckAt).toEqual(at(64_000));
  });

  it.each(['HEALTHY', 'FAILED'] as const)('keeps normal intervals for %s results during an incident', (outcome) => {
    expect(schedule({ incident: 'OPEN', outcome }).nextCheckAt).toEqual(at(34_000));
  });

  it('restarts stability at zero once resolved', () => {
    expect(schedule({ incident: 'RESOLVED', healthyStreak: 15 })).toEqual({
      healthyStreak: 0, nextCheckAt: at(34_000),
    });
  });
});
