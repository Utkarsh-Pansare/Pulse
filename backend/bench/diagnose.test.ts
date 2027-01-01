import { describe, expect, it } from 'vitest';
import { account, deliveryCounts, diagnosticOptions, duration, gapStage, observedGapStage, type Terminal } from './diagnose.js';
import { preProbeLoss, publicationTiming, rankJob, withPrioritized } from './queue-order.js';

function row(id: string, due: number, started: number | null, finished: number, gap: string | null = null): Terminal {
  return { id, target: 'critical-1', due, started, finished, gap };
}

describe('diagnostic accounting', () => {
  it('keeps the default destination and accepts only explicit Phase 11D output', () => {
    expect(diagnosticOptions([])).toEqual({ mode: '--audit', destination: 'phase-11c' });
    expect(diagnosticOptions(['--trace', '--output', 'phase-11d'])).toEqual({ mode: '--trace', destination: 'phase-11d' });
    expect(diagnosticOptions(['--audit', '--output', 'phase-11d']).destination).toBe('phase-11d');
    expect(() => diagnosticOptions(['--trace', '--output', 'phase-11c'])).toThrow();
    expect(() => diagnosticOptions(['--trace', '--output', '../phase-11d'])).toThrow();
  });

  it('requires a valid arm for Phase 11E traces and leaves historical destinations alone', () => {
    expect(diagnosticOptions(['--trace', '--output', 'phase-11e', '--arm', 'control']))
      .toEqual({ mode: '--trace', destination: 'phase-11e', arm: 'control' });
    expect(diagnosticOptions(['--trace', '--output', 'phase-11e', '--arm', 'ranked']).arm).toBe('ranked');
    expect(() => diagnosticOptions(['--trace', '--output', 'phase-11e'])).toThrow();
    expect(() => diagnosticOptions(['--trace', '--output', 'phase-11d', '--arm', 'ranked'])).toThrow();
  });

  it('assigns all existing effective ranks positive BullMQ priorities and counts that state once', () => {
    const job = { name: 'checks', data: { runId: 'run' }, opts: { jobId: 'run-1' } };
    for (const [rank, priority] of [[0, 3], [1, 2], [2, 1]]) {
      expect(rankJob(job, rank)).toEqual({ ...job, opts: { ...job.opts, priority } });
    }
    expect(() => rankJob(job, -1)).toThrow();
    expect(() => rankJob(job, Number.NaN)).toThrow();
    expect(withPrioritized(['waiting', 'active', 'delayed', 'prioritized'])).toEqual(['waiting', 'active', 'delayed', 'prioritized']);
  });

  it('separates expiration before publication from an eligible attempt that expired while queued', () => {
    const deadline = { earliest: 4900, latest: 5100 };
    const eligible = { deadline, submit: 3400, enqueued: 3450 };
    expect(publicationTiming(eligible)).toBe('eligible');
    expect(publicationTiming({ deadline, submit: 4899, enqueued: 5101 })).toBe('uncertain');
    expect(preProbeLoss([])).toBe('before reservation');
    expect(preProbeLoss([{ deadline, submit: 5200, enqueued: 5210 }])).toBe('enqueue after deadline');
    expect(preProbeLoss([eligible])).toBe('expired queued without delivery');
    expect(preProbeLoss([{ ...eligible, delivered: 5100 }])).toBe('expired waiting for worker');
    expect(preProbeLoss([{ ...eligible, delivered: 4800 }])).toBe('worker entered before deadline');
  });
  it('uses half-open finish and due windows independently', () => {
    const result = account([row('a', 5, 8, 10), row('b', 10, null, 19, 'MISSED'),
      row('c', 19, 19, 20), row('d', 20, 20, 21), row('e', 3, 4, 9)], 10, 20);
    expect(result.byFinish).toEqual({ completed: 1, gaps: 1 });
    expect(result.knownDueCohort).toEqual({ completed: 1, gaps: 1 });
    expect(result.dueCarryIn).toEqual({ completed: 1, gaps: 0 });
    expect(result.dueCarryOut).toEqual({ completed: 1, gaps: 0 });
    expect(result.probeCarryIn).toBe(1);
    expect(result.probeCarryOut).toBe(1);
  });

  it('deduplicates terminal evidence by run identity', () => {
    const first = row('one', 10, 11, 12);
    const repeated = { ...first, finished: 13 };
    const result = account([first, repeated, row('two', 10, 11, 12)], 10, 20);
    expect(result).toMatchObject({ distinctRunIds: 2, duplicates: 1, byFinish: { completed: 2, gaps: 0 } });
  });

  it('distinguishes redelivery of the same attempt from redispatch of a run', () => {
    const a = { runId: 'one', attempt: 1 };
    expect(deliveryCounts([a, a, { ...a, attempt: 2 }, { runId: 'two', attempt: 1 }])).toEqual({
      distinctDeliveredRuns: 2, distinctDeliveredAttempts: 3, duplicateDeliveries: 1,
    });
  });

  it('does not infer run identities from legacy target and timestamp fields', () => {
    const legacy = { ...row('unused', 10, 11, 13), id: undefined };
    expect(account([legacy, legacy], 10, 20)).toMatchObject({ distinctRunIds: null, duplicates: 0,
      byFinish: { completed: 2, gaps: 0 } });
  });

  it('records late visibility without moving the finish to a later window', () => {
    const rows = [{ ...row('a', 10, 11, 19), observed: 20 }, { ...row('b', 19, 19, 20), observed: 21 }];
    expect(account(rows, 10, 20)).toMatchObject({ lateVisibility: 1, byFinish: { completed: 1, gaps: 0 } });
  });

  it('keeps a pre-claim signature separate from positive probe evidence', () => {
    const missed = row('one', 4, null, 10, 'MISSED');
    expect(gapStage(missed)).toBe('pre-claim signature');
    expect(gapStage({ ...missed, probeSeen: true })).toBe('post-probe');
    expect(gapStage(row('two', 4, 5, 10, 'WORKER_LOST'))).toBe('unknown');
    expect(observedGapStage(missed, false, false)).toBe('unknown');
    expect(observedGapStage(missed, true, true)).toBe('unknown');
    expect(observedGapStage(missed, true, false)).toBe('pre-probe');
    expect(observedGapStage({ ...missed, probeSeen: true }, true, false)).toBe('post-probe');
  });

  it('omits absent or inverted stage times and preserves valid zeroes', () => {
    expect(duration(undefined, 3)).toBeNull();
    expect(duration(0, undefined)).toBeNull();
    expect(duration(4, 2)).toBeNull();
    expect(duration(0, 0)).toBe(0);
  });
});
