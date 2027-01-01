import { initialDueAt, normalIntervalMs, type Priority, type SchedulingMode } from '../src/scheduling/policy.js';

export const modes = ['FIXED', 'PRIORITY', 'ADAPTIVE'] as const satisfies readonly SchedulingMode[];
export const tiers = ['CRITICAL', 'STANDARD', 'LOW'] as const satisfies readonly Priority[];
const mix = Object.freeze({ CRITICAL: 5, STANDARD: 35, LOW: 60 } as const);
const minute = 60_000;

export const model = Object.freeze({
  warmupMs: 12 * minute, windowMs: 30 * minute, slots: 10, priorityAgingMs: 5_000,
  baseIntervalsMs: Object.freeze({ ...normalIntervalMs }), requestDurationMinMs: 80, requestDurationMaxMs: 600,
});

export const smokeConfig = Object.freeze({
  seed: 42, workers: 1, concurrency: 1, rate: 20, tickMs: 500, priorityAgingMs: 5_000,
  leaseMs: 10_000, maximumModeMs: 30_000, stopSchedulingAtMs: 18_000, targetPath: '/healthy',
});

export type Target = Readonly<{ id: string; tier: Priority; initialDueMs: number; durationMs: number }>;
export type Episode = Readonly<{
  id: string; monitorId: string; tier: Priority; length: 'short' | 'sustained'; onsetMs: number; endMs: number;
}>;

function randomStream(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1_664_525) + 1_013_904_223) >>> 0;
    return value / 2 ** 32;
  };
}

export function buildWorkload(seed: number) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Seed must be a 32-bit unsigned integer.');
  const monitorRandom = randomStream(seed ^ 0xb31f6541);
  const outageRandom = randomStream(seed ^ 0x9e3779b9);
  const integer = (min: number, max: number) => min + Math.floor(outageRandom() * (max - min + 1));
  const targets: Target[] = [];
  const episodes: Episode[] = [];
  for (const tier of tiers) {
    for (let index = 0; index < mix[tier]; index++) {
      const id = `${tier.toLowerCase()}-${String(index + 1).padStart(2, '0')}`;
      const initialDueMs = initialDueAt(tier, 0, monitorRandom()).getTime();
      const durationMs = model.requestDurationMinMs + Math.floor(monitorRandom() *
        (model.requestDurationMaxMs - model.requestDurationMinMs + 1));
      targets.push(Object.freeze({ id, tier, initialDueMs, durationMs }));
      function addEpisode(length: Episode['length'], sequence: number, onsetMs: number, duration: number) {
        episodes.push(Object.freeze({ id: `${id}-${sequence + 1}`, monitorId: id, tier, length, onsetMs, endMs: onsetMs + duration }));
      }
      if (tier === 'CRITICAL') {
        for (let wave = 0; wave < 6; wave++) {
          const onset = 80_000 + wave * 290_000 + integer(0, 31_999);
          if (wave < 4) addEpisode('sustained', wave, onset, integer(30_000, 60_000));
          else addEpisode('short', wave, onset, integer(800, 4_000));
        }
      } else if (index < 4) {
        const offset = tier === 'LOW' ? 95_000 : 0;
        addEpisode('short', 0, 220_000 + offset + integer(0, 67_999), 40_000);
        addEpisode('sustained', 1, 845_000 + offset + integer(0, 65_999), integer(180_000, 240_000));
      }
    }
  }
  episodes.sort((a, b) => a.onsetMs - b.onsetMs);
  return Object.freeze({ version: 1, seed, mix, targets: Object.freeze(targets), episodes: Object.freeze(episodes) });
}

export function smokeSubset(workload: ReturnType<typeof buildWorkload>) {
  return tiers.map((tier) => {
    const target = workload.targets.find((item) => item.tier === tier);
    if (!target) throw new Error(`No ${tier} workload target.`);
    return target;
  });
}

export function inWindow(time: number, from: number, to: number) {
  return time >= from && time < to;
}

export function failsAt(episodes: readonly Episode[], probeStartMs: number) {
  return episodes.some(({ onsetMs, endMs }) => inWindow(probeStartMs, onsetMs, endMs));
}
