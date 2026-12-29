export const normalIntervalMs = { CRITICAL: 5_000, STANDARD: 30_000, LOW: 60_000 } as const;

export type Priority = keyof typeof normalIntervalMs;

export function initialDueAt(priority: Priority, now: number, random: number) {
  return new Date(now + Math.floor(random * normalIntervalMs[priority]));
}

export function nextFixedDueAt(priority: Priority, anchor: Date, now: Date) {
  const interval = normalIntervalMs[priority];
  const elapsed = now.getTime() - anchor.getTime();
  return new Date(anchor.getTime() + Math.max(1, Math.floor(elapsed / interval) + 1) * interval);
}
