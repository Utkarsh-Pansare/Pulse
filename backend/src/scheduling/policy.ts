const intervals = {
  CRITICAL: { normal: 5_000, stable: 5_000, confirmation: 2_000 },
  STANDARD: { normal: 30_000, stable: 60_000, confirmation: 5_000 },
  LOW: { normal: 60_000, stable: 120_000, confirmation: 10_000 },
} as const;

export const normalIntervalMs = {
  CRITICAL: intervals.CRITICAL.normal,
  STANDARD: intervals.STANDARD.normal,
  LOW: intervals.LOW.normal,
};
export const priorityRank = { LOW: 0, STANDARD: 1, CRITICAL: 2 } as const;

export type Priority = keyof typeof intervals;
export type SchedulingMode = 'FIXED' | 'PRIORITY' | 'ADAPTIVE';

export function initialDueAt(priority: Priority, now: number, random: number) {
  return new Date(now + Math.floor(random * normalIntervalMs[priority]));
}

export function nextFixedDueAt(priority: Priority, anchor: Date, now: Date) {
  return nextRegularDueAt(normalIntervalMs[priority], anchor, now);
}

function nextRegularDueAt(interval: number, anchor: Date, now: Date) {
  const elapsed = now.getTime() - anchor.getTime();
  return new Date(anchor.getTime() + Math.max(1, Math.floor(elapsed / interval) + 1) * interval);
}

type ScheduledObservation = {
  mode: SchedulingMode;
  priority: Priority;
  healthyStreak: number;
  confirmFailure: boolean;
  incident: 'NONE' | 'OPEN' | 'RESOLVED';
  outcome: 'HEALTHY' | 'DEGRADED' | 'FAILED';
  startedAt: Date;
  finishedAt: Date;
  now: Date;
};

export function scheduleObservation(input: ScheduledObservation) {
  const tier = intervals[input.priority];
  if (input.confirmFailure) {
    return {
      healthyStreak: 0,
      nextCheckAt: new Date(Math.max(input.finishedAt.getTime() + tier.confirmation, input.now.getTime())),
    };
  }

  const healthyStreak = input.outcome === 'HEALTHY' && input.incident !== 'RESOLVED' ? input.healthyStreak + 1 : 0;
  const interval = input.mode === 'ADAPTIVE' && input.incident === 'NONE' && healthyStreak >= 10 ? tier.stable : tier.normal;
  return {
    healthyStreak,
    nextCheckAt: nextRegularDueAt(interval, input.startedAt, input.now),
  };
}
