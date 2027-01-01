import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transitionIncident, type OpenIncident } from '../src/modules/incidents/transition.js';
import { nextFixedDueAt, normalIntervalMs, priorityRank, scheduleObservation, type Priority, type SchedulingMode } from '../src/scheduling/policy.js';
import { distribution, matchEpisodes, saveOffline, savings, type Confirmation } from './metrics.js';
import { buildWorkload, failsAt, model, modes, tiers, type Episode, type Target } from './workload.js';

type Due = { target: Target; due: number };
type Monitor = Due & {
  healthyStreak: number; health: string; first_failure_at: Date | null; firstFailedStart: number | null;
  incident?: OpenIncident; active?: { started: number; finished: number; failed: boolean };
};
type Counts = { attempts: number; completions: number; gaps: number; failedChecks: number; inFlight: number; queued: number };
type Samples = Counts & { dispatch: number[]; intervals: number[] };

const empty = (): Samples => ({ attempts: 0, completions: 0, gaps: 0, failedChecks: 0, inFlight: 0, queued: 0, dispatch: [], intervals: [] });
const date = (time: number) => new Date(time);

export function dueRank(mode: SchedulingMode, tier: Priority, overdueMs: number, agingMs: number) {
  // Model the SQL expression from scheduling/dispatch.ts using the production base ranks.
  const base = mode === 'FIXED' ? priorityRank.STANDARD : priorityRank[tier];
  return Math.min(priorityRank.CRITICAL, base + Math.floor(Math.max(0, overdueMs) / agingMs));
}

function orderDue(mode: SchedulingMode, now: number) {
  const rank = (row: Due) => dueRank(mode, row.target.tier, now - row.due, model.priorityAgingMs);
  return (a: Due, b: Due) => rank(b) - rank(a) || a.due - b.due || Number(a.target.id > b.target.id) - Number(a.target.id < b.target.id);
}

function freshMonitors(targets: readonly Target[]): Monitor[] {
  return targets.map((target) => ({ target, due: target.initialDueMs, healthyStreak: 0,
    health: 'UNKNOWN', first_failure_at: null, firstFailedStart: null }));
}

function summarize(samples: Samples) {
  const { dispatch, intervals, ...counts } = samples;
  return { ...counts, dispatchDelay: distribution(dispatch), intervals: distribution(intervals) };
}

function simulate(mode: SchedulingMode, monitors: Monitor[], from: number, to: number,
  episodes: readonly Episode[], slots: number = model.slots) {
  const samples = new Map(tiers.map((tier) => [tier, empty()] as const));
  const lastStart = new Map<string, number>();
  const confirmations = new Map<string, Confirmation>();
  const outages = new Map<string, Episode[]>();
  for (const episode of episodes) {
    const items = outages.get(episode.monitorId) ?? [];
    items.push(episode);
    outages.set(episode.monitorId, items);
  }

  function finish(monitor: Monitor, run: NonNullable<Monitor['active']>, now: number, counts: Samples) {
    counts.completions++;
    if (run.failed) counts.failedChecks++;
    const outcome = run.failed ? 'FAILED' : 'HEALTHY';
    const finishedAt = date(now);
    const { health, firstFailureAt, confirmFailure, event } = transitionIncident(monitor, monitor.incident,
      { outcome, errorKind: run.failed ? 'HTTP_STATUS' : null }, finishedAt);

    // Store the production transition's changes in memory instead of writing incident rows.
    if (event?.type === 'OPENED') {
      const id = `${monitor.target.id}@${now - from}`;
      if (monitor.firstFailedStart === null) throw new Error('Incident opened without a first failed probe.');
      monitor.incident = { id, first_failure_at: event.firstFailureAt, recovery_started_at: null };
      confirmations.set(id, { id, monitorId: monitor.target.id, tier: monitor.target.tier,
        firstFailedProbeMs: monitor.firstFailedStart - from, firstFailureMs: event.firstFailureAt.getTime() - from,
        confirmedMs: now - from, resolvedMs: null });
    } else if (event && monitor.incident) {
      if (event.type === 'RESOLVED') {
        const confirmation = confirmations.get(event.incidentId);
        if (confirmation) confirmation.resolvedMs = now - from;
        monitor.incident = undefined;
      } else monitor.incident.recovery_started_at = event.type === 'RECOVERING' ? finishedAt : null;
    }

    const schedule = scheduleObservation({ mode, priority: monitor.target.tier, healthyStreak: monitor.healthyStreak,
      confirmFailure, incident: event?.type === 'RESOLVED' ? 'RESOLVED' : monitor.incident ? 'OPEN' : 'NONE',
      outcome, startedAt: date(run.started), finishedAt, now: finishedAt });
    monitor.healthyStreak = schedule.healthyStreak;
    monitor.due = schedule.nextCheckAt.getTime();
    monitor.health = health;
    monitor.first_failure_at = firstFailureAt;
    if (confirmFailure) monitor.firstFailedStart = run.started;
    else if (firstFailureAt === null) monitor.firstFailedStart = null;
    monitor.active = undefined;
  }

  for (let now = from; now < to;) {
    let free = slots;
    const ready: Monitor[] = [];
    for (const monitor of monitors) {
      const counts = samples.get(monitor.target.tier)!;
      if (monitor.active?.finished === now) finish(monitor, monitor.active, now, counts);
      if (monitor.active) { free--; continue; }
      if (monitor.due + normalIntervalMs[monitor.target.tier] <= now) {
        counts.gaps++;
        monitor.due = nextFixedDueAt(monitor.target.tier, date(monitor.due), date(now)).getTime();
      }
      if (monitor.due <= now) ready.push(monitor);
    }

    if (free && ready.length) {
      ready.sort(orderDue(mode, now));
      for (const monitor of ready.slice(0, free)) {
        const { target, due } = monitor;
        monitor.active = { started: now, finished: now + target.durationMs,
          failed: failsAt(outages.get(target.id) ?? [], now - from) };
        const counts = samples.get(target.tier)!;
        counts.attempts++;
        counts.dispatch.push(now - due);
        const previous = lastStart.get(target.id);
        if (previous !== undefined) counts.intervals.push(now - previous);
        lastStart.set(target.id, now);
      }
    }

    now = Math.min(...monitors.map(({ active, target, due }) => active?.finished ??
      (due > now ? due : due + normalIntervalMs[target.tier])));
  }

  for (const monitor of monitors) {
    const counts = samples.get(monitor.target.tier)!;
    if (monitor.active) counts.inFlight++;
    else if (monitor.due < to) counts.queued++;
  }
  const total = empty();
  const countsKeys = ['attempts', 'completions', 'gaps', 'failedChecks', 'inFlight', 'queued'] as const;
  for (const row of samples.values()) {
    for (const key of countsKeys) total[key] += row[key];
    total.dispatch.push(...row.dispatch);
    total.intervals.push(...row.intervals);
  }
  return { window: { fromMs: from, toMs: to }, total: summarize(total),
    byTier: tiers.map((tier) => ({ tier, ...summarize(samples.get(tier)!) })),
    detection: matchEpisodes(episodes, [...confirmations.values()]) };
}

export function contentionFixture() {
  const simultaneous = (['LOW', 'STANDARD', 'CRITICAL'] as const).map((tier, index) => ({
    due: 0, target: { id: `fixture-${index + 1}`, tier, initialDueMs: 0, durationMs: 200 },
  }));
  const order = (mode: SchedulingMode) => {
    const waiting = [...simultaneous];
    const dispatched: Priority[] = [];
    let now = 0;
    while (waiting.length) {
      waiting.sort(orderDue(mode, now));
      const { target } = waiting.shift()!;
      dispatched.push(target.tier);
      now += target.durationMs;
    }
    return dispatched;
  };
  const aged = (now: number) => [simultaneous[0], { ...simultaneous[2], due: now }]
    .sort(orderDue('PRIORITY', now)).map(({ target }) => target.tier);
  return { slots: 1, serviceMs: 200, fixed: order('FIXED'), priority: order('PRIORITY'),
    beforeFullAge: aged(2 * model.priorityAgingMs - 1), atFullAge: aged(2 * model.priorityAgingMs) };
}

export function singleFailureFixture() {
  const target: Target = { id: 'fixture-single', tier: 'CRITICAL', initialDueMs: 0, durationMs: 200 };
  const outage: Episode = { id: 'isolated', monitorId: target.id, tier: target.tier, length: 'short', onsetMs: 0, endMs: 1 };
  const result = simulate('FIXED', freshMonitors([target]), 0, 4_000, [outage], 1);
  return { failedChecks: result.total.failedChecks, completions: result.total.completions,
    opened: result.detection.total.detected + result.detection.unmatched.length };
}

export function compare(seed: number) {
  const workload = buildWorkload(seed);
  const warmup = [];
  const runs: Array<ReturnType<typeof simulate> & { mode: SchedulingMode; scenario: 'healthy' | 'outages' }> = [];
  for (const mode of modes) {
    const warmed = freshMonitors(workload.targets);
    const warm = simulate(mode, warmed, 0, model.warmupMs, []);
    const minLowStreak = Math.min(...warmed.filter(({ target }) => target.tier === 'LOW').map(({ healthyStreak }) => healthyStreak));
    if (minLowStreak < 10) throw new Error('Extend the common warm-up for all modes before comparing.');
    warmup.push({ mode, minLowStreak, window: warm.window, total: warm.total, byTier: warm.byTier });
    for (const scenario of ['healthy', 'outages'] as const) {
      runs.push({ mode, scenario, ...simulate(mode, structuredClone(warmed), model.warmupMs,
        model.warmupMs + model.windowMs, scenario === 'outages' ? workload.episodes : []) });
    }
  }
  const reductions = (priority: number, adaptive: number) => ({ priority, adaptive, percent: savings(priority, adaptive) });
  return { config: model, workload, warmup, runs, fixtures: { contention: contentionFixture(), singleFailure: singleFailureFixture() },
    savings: (['healthy', 'outages'] as const).map((scenario) => {
      const priority = runs.find((run) => run.scenario === scenario && run.mode === 'PRIORITY')!;
      const adaptive = runs.find((run) => run.scenario === scenario && run.mode === 'ADAPTIVE')!;
      return { scenario, overall: reductions(priority.total.attempts, adaptive.total.attempts),
        byTier: priority.byTier.map((tier, index) => ({ tier: tier.tier, ...reductions(tier.attempts, adaptive.byTier[index].attempts) })) };
    }),
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--seed' || !/^\d+$/.test(args[1]))) {
    throw new Error('Usage: npm run bench:compare --workspace backend -- --seed 42');
  }
  const result = compare(args.length ? Number(args[1]) : 42);
  await saveOffline(result);
  console.log(JSON.stringify({ config: result.config, seed: result.workload.seed, version: result.workload.version,
    mix: result.workload.mix, episodes: result.workload.episodes.length, savings: result.savings }, null, 2));
}
