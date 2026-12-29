import { describe, expect, it } from 'vitest';
import { outageAtMs, recoveryAtMs, selectScenario } from '../../src/scenarios.js';

describe('simulator scenarios', () => {
  it.each([
    ['/healthy', 200, 0], ['/slow', 200, 900], ['/failure', 500, 0],
    ['/unavailable', 503, 0], ['/timeout', 200, 3000],
  ])('returns the fixed status and delay for %s', (path, status, delayMs) => {
    expect(selectScenario(path, 42, 2500)).toEqual({ status, delayMs });
  });

  it('replays the unstable timeline by seed and slot regardless of request order', () => {
    const slots = Array.from({ length: 20 }, (_, slot) => slot * 1000);
    const replay = (seed: number) => slots.map((time) => selectScenario('/unstable', seed, time)?.status);
    const first = replay(42);
    expect(new Set(first)).toEqual(new Set([200, 503]));
    expect(replay(43)).not.toEqual(first);
    const reverse = [...slots].reverse().map((time) => selectScenario('/unstable', 42, time + 999)?.status);
    expect(reverse.reverse()).toEqual(first);
    expect(replay(42)).toEqual(first);
  });

  it('increases the degraded delay only at whole seconds and caps it', () => {
    const delay = (elapsed: number) => selectScenario('/degraded', 42, elapsed)?.delayMs;
    expect([delay(999), delay(1000), delay(14999), delay(15000), delay(22000)]).toEqual([0, 100, 1400, 1500, 1500]);
  });

  it('enters and leaves the recovery outage on exact time boundaries', () => {
    expect([outageAtMs, recoveryAtMs]).toEqual([5_000, 35_000]);
    const elapsed = [0, outageAtMs - 1, outageAtMs, recoveryAtMs - 1, recoveryAtMs];
    expect(elapsed.map((time) => selectScenario('/recovery', 42, time)?.status)).toEqual([200, 200, 503, 503, 200]);
  });

  it('returns no scenario for unknown routes', () => {
    expect(selectScenario('/unknown', 42, 0)).toBeNull();
  });
});
