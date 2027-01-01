import { mkdir, rename, writeFile } from 'node:fs/promises';
import { distribution, savings, toolchain } from './metrics.js';
import { inWindow, tiers } from './workload.js';
import type { Priority, SchedulingMode } from '../src/scheduling/policy.js';

export const seed = 42;
export const limits = { liveMs: 45 * 60_000, cleanupReserveMs: 90_000, probes: 8_000 };
export const runtime = { schedulerInstances: 1, concurrencyPerWorker: 1, tickMs: 500, batch: 50, rate: 20,
  leaseMs: 10_000, agingMs: 5_000, poolMax: 3, sampleMs: 10_000, incidentPollMs: 1_000, drainMs: 5_000,
  outageMs: 35_000, probeTimeoutMs: 2_000, fixtureQuota: 100, dbRegion: null };
export type Window = { label: 'scaling' | 'savings' | 'detection' | 'capacity'; fromMs: number; toMs: number };
export type Case = { id: string; mode: SchedulingMode; workers: number; count: number; durationMs: number; windows: Window[] };
const minute = 60_000;
export const defaultCases: Case[] = [
  { id: 'priority-1', mode: 'PRIORITY', workers: 1, count: 100, durationMs: 14 * minute,
    windows: [{ label: 'scaling', fromMs: minute, toMs: 4 * minute }, { label: 'savings', fromMs: 12 * minute, toMs: 14 * minute }] },
  ...[2, 4].map((workers): Case => ({ id: `priority-${workers}`, mode: 'PRIORITY', workers, count: 100, durationMs: 4 * minute,
    windows: [{ label: 'scaling', fromMs: minute, toMs: 4 * minute }] })),
  { id: 'detection', mode: 'ADAPTIVE', workers: 1, count: 5, durationMs: 6 * minute, windows: [] },
  { id: 'adaptive-1', mode: 'ADAPTIVE', workers: 1, count: 100, durationMs: 14 * minute,
    windows: [{ label: 'savings', fromMs: 12 * minute, toMs: 14 * minute }] },
];
export const capacityCases: Case[] = [200, 500, 1_000].map(count => ({ id: `capacity-${count}`, mode: 'PRIORITY', workers: 4,
  count, durationMs: 4 * minute, windows: [{ label: 'capacity', fromMs: minute, toMs: 4 * minute }] }));

export type Probe = [target: string, arrivalMs: number, httpStatus: number];
export type Check = [target: string, dueMs: number, startedMs: number | null, finishedMs: number,
  outcome: string, error: string | null, queueMs: number | null, durationMs: number | null];
export type TargetInfo = { id: string; tier: Priority; initialDueMs: number };
export type Sample = { boundaryMs: number; observedMs: number; dbOffsetMs: number; dbRttMs: number;
  waiting: number; active: number; delayed: number; overdue: number; oldestMs: number; slots: number;
  healthyLow: number; minLow: number | null; cpuMs: number; rssMiB: number; infraErrors: number };
export type Episode = { id: string; target: string; offsetMs: number; onsetMs: number | null; endMs: number | null };
export type Incident = { id: string; target: string; firstFailureMs: number; firstVisibleMs: number; resolvedVisibleMs: number | null };
export type Status = 'running' | 'complete' | 'interrupted' | 'failed' | 'truncated';
export type Attempt = { id: string; config: Case; status: Status; host: ReturnType<typeof toolchain>;
  takenAt: string; elapsedMs: number; permits: number; targets: TargetInfo[]; probes: Probe[]; checks: Check[];
  samples: Sample[]; episodes: Episode[]; incidents: Incident[]; incidentReads: Array<[number, number]>;
  windows: Window[]; duplicateOutcomes: number | null; error: string | null; infra: string[];
  cleanup: { beforeRows: number | null; beforeKeys: number | null; afterRows: number | null; afterKeys: number | null };
  dispositionCorrection?: { originalFingerprint: string; originalStatus: Status; originalError: string; explanation: string } };
export type Report = { version: 1; fingerprint: string; suite: 'default' | 'capacity'; attempts: Attempt[] };

export function resumable(attempt: Attempt, config: Case) {
  return attempt.status === 'complete' && attempt.cleanup.afterRows === 0 && attempt.cleanup.afterKeys === 0
    && JSON.stringify(attempt.config) === JSON.stringify(config);
}

export function budgetAllows(elapsedMs: number, permits: number) {
  return elapsedMs < limits.liveMs - limits.cleanupReserveMs && permits < limits.probes;
}

export function checkIsolation(input: { database: string; redisDb: number; redisHost: string; origin: string; ids: string[];
  matches: number; expected: number; beforeRows: number; beforeKeys: number }) {
  if (input.database !== 'pulse_test' || input.redisDb !== 1 || !['127.0.0.1', '::1'].includes(input.redisHost)
    || !/^http:\/\/127\.0\.0\.1:\d+$/.test(input.origin) || !input.expected || new Set(input.ids).size !== input.expected
    || input.matches !== input.expected || input.beforeRows !== 0 || input.beforeKeys !== 0) {
    throw new Error('Exclusive guarded fixture scope could not be verified.');
  }
}

export function detect(episodes: Episode[], incidents: Incident[]) {
  const unused = new Map(incidents.map(incident => [incident.id, incident]));
  const rows = episodes.map(episode => {
    const match = episode.onsetMs === null ? undefined : [...unused.values()].find(incident => incident.target === episode.target &&
      inWindow(incident.firstFailureMs, episode.onsetMs!, episode.endMs ?? Infinity));
    if (match) unused.delete(match.id);
    return { ...episode, missed: episode.endMs !== null && !match, incomplete: episode.onsetMs !== null &&
      (episode.endMs === null || Boolean(match && match.resolvedVisibleMs === null)),
    late: Boolean(match && episode.endMs !== null && match.firstVisibleMs >= episode.endMs),
    upperBoundMs: match ? match.firstVisibleMs - episode.onsetMs! : null, incident: match ?? null };
  });
  return { rows, injected: episodes.filter(episode => episode.onsetMs !== null).length,
    detected: rows.filter(row => row.incident).length, missed: rows.filter(row => row.missed).length,
    incomplete: rows.filter(row => row.incomplete).length, late: rows.filter(row => row.late).length,
    falseAlarms: [...unused.values()], bound: distribution(rows.flatMap(row => row.upperBoundMs === null ? [] : [row.upperBoundMs])) };
}

export function summarize(attempt: Attempt, window: Window) {
  const contains = (time: number) => inWindow(time, window.fromMs, window.toMs);
  const span = (window.toMs - window.fromMs) / 1000;
  const tierFor = new Map(attempt.targets.map(target => [target.id, target.tier]));
  const selected = attempt.checks.filter(([, , , time]) => contains(time));
  const started = attempt.probes.filter(([, time]) => contains(time));
  const endings = attempt.samples.filter(sample => sample.boundaryMs >= window.fromMs && sample.boundaryMs <= window.toMs);
  const initial = endings.find(sample => sample.boundaryMs === window.fromMs);
  const pending = endings.find(sample => sample.boundaryMs === window.toMs);
  const total = (rows: Check[]) => rows.filter(([, , , , outcome]) => outcome !== 'GAP').length;
  const resourceSamples = endings.filter(sample => sample.boundaryMs > window.fromMs);
  const byTier = tiers.map(tier => {
    const completions = selected.filter(([id]) => tierFor.get(id) === tier);
    const launched = attempt.checks.filter(([id, , start, , outcome]) => tierFor.get(id) === tier && outcome !== 'GAP' && start !== null && contains(start));
    return { tier, starts: started.filter(([id]) => tierFor.get(id) === tier).length, completed: total(completions),
      gaps: completions.filter(([, , , , outcome]) => outcome === 'GAP').length,
      dueToStart: distribution(launched.map(([, due, start]) => start! - due)),
      enqueueToWorker: distribution(launched.flatMap(([, , , , , , queue]) => queue === null ? [] : [queue])),
      httpDuration: distribution(launched.flatMap(([, , , , , , , duration]) => duration === null ? [] : [duration])) };
  });
  const minute = Math.min(60_000, window.toMs - window.fromMs);
  const first = (time: number) => inWindow(time, window.fromMs, window.fromMs + minute);
  const last = (time: number) => inWindow(time, window.toMs - minute, window.toMs);
  function averages(filter: (time: number) => boolean, from: number, to: number) {
    const points = endings.filter(sample => sample.boundaryMs > from && sample.boundaryMs <= to);
    const average = (pick: (point: Sample) => number) => points.length ? points.reduce((sum, point) => sum + pick(point), 0) / points.length : null;
    const timed = attempt.checks.filter(([, , time, , outcome]) => outcome !== 'GAP' && time !== null && filter(time));
    return { checksPerSecond: total(selected.filter(([, , , time]) => filter(time))) / (minute / 1_000),
      overdue: average(point => point.overdue), queue: average(point => point.waiting + point.delayed),
      dueP95Ms: distribution(timed.map(([, due, start]) => start! - due)).p95Ms };
  }
  const firstMinute = averages(first, window.fromMs, window.fromMs + minute);
  const lastMinute = averages(last, window.toMs - minute, window.toMs);
  const gaps = selected.length - total(selected);
  const warnings = [gaps > 0 && 'coverage gaps', lastMinute.checksPerSecond + 0.1 < firstMinute.checksPerSecond && 'falling completion rate',
    lastMinute.overdue !== null && firstMinute.overdue !== null && lastMinute.overdue > firstMinute.overdue + 1 && 'rising overdue backlog',
    lastMinute.queue !== null && firstMinute.queue !== null && lastMinute.queue > firstMinute.queue + 1 && 'rising queue depth',
    lastMinute.dueP95Ms !== null && firstMinute.dueP95Ms !== null && lastMinute.dueP95Ms > firstMinute.dueP95Ms + 250 && 'rising due-to-start p95'].filter(Boolean);
  return { ...window, starts: started.length, completed: total(selected), gaps, errors: selected.filter(row => row[4] === 'FAILED').length,
    persistedRows: selected.length, through: span ? total(selected) / span : null, byTier,
    firstMinute, lastMinute, warnings, initial: initial ?? null, pending: pending ?? null,
    processCpuMs: pending && initial ? pending.cpuMs - initial.cpuMs : null,
    peakSampledRssMiB: resourceSamples.length ? Math.max(...resourceSamples.map(point => point.rssMiB)) : null };
}

export const resumeCommand = 'npm.cmd run bench:live --workspace backend -- --default --resume';
const show = (value: number | null | undefined, digits = 2) => value == null ? '—' : Number(value.toFixed(digits)).toString();
const ratio = (value: number | null) => value === null ? 'unavailable' : `${show(value)}%`;
const pairs = (row: ReturnType<typeof distribution>) => `${show(row.p50Ms)} / ${show(row.p95Ms)} (${row.samples})`;

export function results(report: Report) {
  const rows = report.attempts.flatMap(attempt => attempt.windows.map(window => ({
    case: attempt.config.id, attempt: attempt.id, workers: attempt.config.workers, status: attempt.status, ...summarize(attempt, window),
  })));
  const baseline = rows.find(row => row.case === 'priority-1' && row.label === 'savings' && row.status === 'complete');
  const adaptive = rows.find(row => row.case === 'adaptive-1' && row.label === 'savings' && row.status === 'complete');
  const warmed = Boolean(baseline && adaptive && [baseline, adaptive].every(row => row.initial?.minLow != null && row.initial.minLow >= 10));
  const series = report.attempts.map(attempt => ({ attempt: attempt.id, rows: attempt.samples.flatMap((sample, i) => {
    if (i === 0) return [];
    const from = attempt.samples[i - 1].boundaryMs;
    const to = sample.boundaryMs;
    const checks = attempt.checks.filter(row => inWindow(row[3], from, to));
    const unique = new Set(checks.map(row => `${row[0]}/${row[1]}`));
    return [{ from, to, starts: attempt.probes.filter(row => inWindow(row[1], from, to)).length,
      completed: checks.filter(row => row[4] !== 'GAP').length, gaps: checks.filter(row => row[4] === 'GAP').length,
      errors: checks.filter(row => row[4] === 'FAILED').length, duplicateOutcomes: checks.length - unique.size,
      queueDepth: sample.waiting + sample.active + sample.delayed, overdue: sample.overdue, oldestOverdueMs: sample.oldestMs }];
  }) }));
  return { rows, series, healthySavings: { warmed, percent: warmed ? savings(baseline!.starts, adaptive!.starts) : null,
    rawPercent: baseline && adaptive ? savings(baseline.starts, adaptive.starts) : null,
    byTier: baseline && adaptive ? baseline.byTier.map((tier, i) => ({ tier: tier.tier,
      priority: tier.starts, adaptive: adaptive.byTier[i].starts, percent: savings(tier.starts, adaptive.byTier[i].starts) })) : [] },
  detection: report.attempts.filter(attempt => attempt.config.id === 'detection').map(attempt => ({ status: attempt.status,
    ...detect(attempt.episodes, attempt.incidents), readRtt: distribution(attempt.incidentReads.map(([, rtt]) => rtt)) })) };
}

function markdown(report: Report) {
  const data = results(report);
  const text = ['# Phase 11B · Live pipeline benchmark', '',
    `Report version ${report.version}. Seed ${seed}. Code fingerprint **${report.fingerprint}**. Suite **${report.suite}**.`, '',
    '## Reproduce', '', '```powershell', 'npm.cmd run bench:test --workspace backend', 'npm.cmd run typecheck --workspace backend',
    'npm.cmd run build --workspace backend', 'npm.cmd run bench:live --workspace backend -- --plan', 'wsl -d Ubuntu -- redis-cli ping',
    resumeCommand, 'git diff --check', '```', '',
    'The default suite uses one scheduler and one, two or four real BullMQ Worker instances in one Node process. Each worker has concurrency 1 and shares one guarded pool (maximum 3 connections). Measurements include combined driver, simulator and worker-process CPU and RSS. Per-worker CPU and RSS, actual database writes, Neon usage and region are unavailable. Persisted rows count result records only.', '',
    'Times are monotonic milliseconds from the start of each case unless stated otherwise. Simulator arrivals are counted as actual probe starts at the loopback endpoint. Starts, completions and gaps use half-open windows and separate timestamps. Enqueue-to-worker-start uses the BullMQ job creation timestamp and processor entry on the same clock. Due-to-start compares the local probe clock with the database due time after midpoint clock-offset correction. The correction has RTT uncertainty and does not turn a cross-host measurement into an exact timestamp.', '',
    'A batched committed-row read on the same monotonic clock gives an upper bound on incident visibility, including the polling interval and network/read time. A late result means its upper bound is at or after outage end. Actual commit acknowledgement latency is unavailable. The simulator changes a target at the recorded onset and end. Only scheduled checks run. The mode uses 5/30/60-second base intervals, production confirmation rules and seeded initial phases.', '',
    '## Live results', '', '| Case / window | Workers | Starts | Completed | Gaps | Failed | Checks/s | First / last minute checks/s | Pending slots |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const row of data.rows) text.push(`| ${row.case} / ${row.label} (${row.status}) | ${row.workers} | ${row.starts} | ${row.completed} | ${row.gaps} | ${row.errors} | ${show(row.through, 3)} | ${show(row.firstMinute.checksPerSecond, 3)} / ${show(row.lastMinute.checksPerSecond, 3)} | ${show(row.pending?.slots)} |`);
  text.push('', '| Case / window | Tier | Starts | Completed | Due-to-start p50 / p95 ms (n) | Enqueue-to-worker p50 / p95 ms (n) | HTTP duration p50 / p95 ms (n) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const row of data.rows) for (const tier of row.byTier) text.push(`| ${row.case} / ${row.label} | ${tier.tier} | ${tier.starts} | ${tier.completed} | ${pairs(tier.dueToStart)} | ${pairs(tier.enqueueToWorker)} | ${pairs(tier.httpDuration)} |`);
  text.push('', '| Case / window | Overdue first / last min avg | Queue first / last min avg | Due-to-start p95 first / last min ms | Process CPU s | Peak sampled RSS MiB | Flags |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const row of data.rows) text.push(`| ${row.case} / ${row.label} | ${show(row.firstMinute.overdue)} / ${show(row.lastMinute.overdue)} | ${show(row.firstMinute.queue)} / ${show(row.lastMinute.queue)} | ${show(row.firstMinute.dueP95Ms)} / ${show(row.lastMinute.dueP95Ms)} | ${show(row.processCpuMs === null ? null : row.processCpuMs / 1000)} | ${show(row.peakSampledRssMiB)} | ${row.warnings.join(', ') || 'none'} |`);
  text.push('', '## Sustained Critical detection', '', '| Status | Detected / injected | Missed | Incomplete | Late bound | False alarms | Upper-bound p95 / worst ms | Poll RTT p95 ms |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const d of data.detection) text.push(`| ${d.status} | ${d.detected} / ${d.injected} | ${d.missed} | ${d.incomplete} | ${d.late} | ${d.falseAlarms.length} | ${show(d.bound.p95Ms)} / ${show(d.bound.maxMs)} | ${show(d.readRtt.p95Ms)} |`);
  text.push('', `Nominal visibility polling cadence ${runtime.incidentPollMs} ms plus read time. NFR-01 targets sustained Critical p95 below 15 seconds to actual commit. NFR-02 targets zero sustained Critical misses. Evaluate only completed, sustained episodes.`, '',
    '## Healthy probe savings', '', `Warmed comparison ${data.healthySavings.warmed ? 'valid' : 'inconclusive or pending'}. Observed weighted difference ${ratio(data.healthySavings.rawPercent)}. Valid warmed savings ${ratio(data.healthySavings.percent)}.`, '',
    '| Tier | Priority starts | Adaptive starts | Observed difference |', '| --- | ---: | ---: | ---: |');
  for (const row of data.healthySavings.byTier) text.push(`| ${row.tier} | ${row.priority} | ${row.adaptive} | ${ratio(row.percent)} |`);
  text.push('', 'NFR-11 targets 30–50% fewer checks while retaining detection reliability. The savings windows use healthy traffic. NFR-03 concerns sustainable throughput. The 100-target mix offers 3.167 scheduled checks/s before overhead, and single-run measurements at this load cannot establish scaling or capacity. There is no capacity inference from Phase 11A.', '',
    '## Attempts and cleanup', '', '| Case | Status | Live elapsed s | Actual starts / permits | Minimum Low streak at savings boundary | Rows before / after | Keys before / after | Duplicate outcomes | Issue |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const a of report.attempts) text.push(`| ${a.config.id} | ${a.status} | ${show(a.elapsedMs / 1000)} | ${a.probes.length} / ${a.permits} | ${show(a.samples.find(s => s.boundaryMs === 720_000)?.minLow)} | ${show(a.cleanup.beforeRows)} / ${show(a.cleanup.afterRows)} | ${show(a.cleanup.beforeKeys)} / ${show(a.cleanup.afterKeys)} | ${show(a.duplicateOutcomes)} | ${a.error ?? '—'} |`);
  for (const a of report.attempts) if (a.dispositionCorrection) text.push('', `${a.config.id} checkpoint correction. ${a.dispositionCorrection.explanation} The original disposition and source fingerprint are retained in JSON.`);
  const host = report.attempts[0]?.host;
  if (host) text.push('', `Host ${host.os}, ${host.cpu}, ${host.logicalCpuCount} logical CPUs, ${host.memoryGiB} GiB RAM. Node ${host.node}, npm ${host.npm ?? 'unavailable'}. Per-attempt metadata is retained in JSON.`);
  text.push('', 'The optional capacity sweep was excluded from the default suite. Phase 11A evidence is in [the separate offline report](phase-11a.md). Sanitized samples, units, target phases, outage episodes and per-case observations are in [phase-11b.json](phase-11b.json).', '');
  return text.join('\n');
}

export const directory = new URL('../../docs/benchmarks/', import.meta.url);
export const rawReport = new URL('phase-11b.json', directory);
export async function checkpoint(report: Report) {
  await mkdir(directory, { recursive: true });
  const output = { ...report, seed, runtime, limits,
    formats: { probes: ['target','arrivalMs','httpStatus'], checks: ['target','dueMs','startedMs','finishedMs','outcome','error','queueMs','durationMs'] },
    ...results(report) };
  for (const [file, value] of [['phase-11b.json', `${JSON.stringify(output)}\n`], ['phase-11b.md', markdown(report)]]) {
    const temporary = new URL(`${file}.${process.pid}.tmp`, directory);
    await writeFile(temporary, value);
    await rename(temporary, new URL(file, directory));
  }
}
