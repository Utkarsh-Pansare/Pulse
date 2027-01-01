import { describe, expect, it } from 'vitest';
import { analyticsWindow } from '../../src/modules/analytics/window.js';

describe('analytics windows', () => {
  const end = Date.parse('2026-03-30T06:17:31.456Z');

  it.each([
    ['1h', '2026-03-30T05:17:31.456Z', 1, 60],
    ['24h', '2026-03-29T06:17:31.456Z', 15, 96],
    ['7d', '2026-03-23T06:17:31.456Z', 60, 168],
    ['30d', '2026-02-28T06:17:31.456Z', 360, 120],
  ] as const)('anchors %s buckets to the exact supplied instant', (range, start, minutes, count) => {
    const window = analyticsWindow(range, end);
    expect(window).toEqual({
      from: new Date(start),
      to: new Date(end),
      bucketMs: minutes * 60_000,
      bucketCount: count,
    });
    expect(window.from.getTime() + window.bucketMs * window.bucketCount).toBe(end);
  });

  it('rolling from a UTC midnight does not move the exclusive boundary', () => {
    const window = analyticsWindow('1h', Date.parse('2026-01-01T00:00:00.000Z'));
    expect(window.from.toISOString()).toBe('2025-12-31T23:00:00.000Z');
    expect(window.to.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
