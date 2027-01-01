export const analyticsRanges = ['1h', '24h', '7d', '30d'] as const;
type AnalyticsRange = typeof analyticsRanges[number];

const minuteMs = 60_000;
const buckets = {
  '1h': { minutes: 1, count: 60 },
  '24h': { minutes: 15, count: 96 },
  '7d': { minutes: 60, count: 168 },
  '30d': { minutes: 360, count: 120 },
} satisfies Record<AnalyticsRange, { minutes: number; count: number }>;

export function analyticsWindow(range: AnalyticsRange, endMs: number) {
  const { minutes, count } = buckets[range];
  const bucketMs = minutes * minuteMs;
  return {
    from: new Date(endMs - count * bucketMs),
    to: new Date(endMs),
    bucketMs,
    bucketCount: count,
  };
}

export type AnalyticsWindow = ReturnType<typeof analyticsWindow>;
