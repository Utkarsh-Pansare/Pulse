import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import type { Priority, SchedulingMode } from '../src/scheduling/policy.js';
import { inWindow, smokeConfig, tiers, type Episode } from './workload.js';

export function percentile(values: readonly number[], percentile: number) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(percentile * sorted.length / 100) - 1];
}

export function distribution(values: readonly number[]) {
  return { samples: values.length, p50Ms: percentile(values, 50), p95Ms: percentile(values, 95),
    maxMs: values.length ? Math.max(...values) : null };
}

export function savings(priority: number, adaptive: number) {
  return priority === 0 ? null : 100 * (priority - adaptive) / priority;
}

export type Confirmation = {
  id: string; monitorId: string; tier: Priority; firstFailedProbeMs: number;
  firstFailureMs: number; confirmedMs: number; resolvedMs: number | null;
};

export function matchEpisodes(episodes: readonly Episode[], confirmations: readonly Confirmation[]) {
  const matches = new Map<string, Confirmation>();
  const seen = new Set<string>();
  const unmatched: Array<Confirmation & { reason: 'duplicate_episode' | 'outside_episode' }> = [];
  for (const confirmation of [...confirmations].sort((a, b) => a.confirmedMs - b.confirmedMs || Number(a.id > b.id) - Number(a.id < b.id))) {
    if (seen.has(confirmation.id)) continue;
    seen.add(confirmation.id);
    const episode = episodes.find((item) => item.monitorId === confirmation.monitorId &&
      inWindow(confirmation.firstFailedProbeMs, item.onsetMs, item.endMs));
    if (episode && !matches.has(episode.id)) matches.set(episode.id, confirmation);
    else unmatched.push({ ...confirmation, reason: episode ? 'duplicate_episode' : 'outside_episode' });
  }
  const perEpisode = episodes.map(({ id, onsetMs, endMs }) => {
    const incident = matches.get(id);
    return { episodeId: id, incident: incident ?? null, delayMs: incident ? incident.confirmedMs - onsetMs : null,
      missed: !incident, late: Boolean(incident && incident.confirmedMs >= endMs) };
  });

  function summarize(selected: readonly Episode[], falseAlarms: number) {
    const ids = new Set(selected.map((item) => item.id));
    const results = perEpisode.filter((item) => ids.has(item.episodeId));
    const delays = results.flatMap((item) => item.delayMs === null ? [] : [item.delayMs]);
    return { injected: results.length, detected: delays.length, missed: results.length - delays.length,
      late: results.filter((item) => item.late).length, falseAlarms, delay: distribution(delays) };
  }

  return {
    perEpisode, unmatched,
    total: summarize(episodes, unmatched.length),
    byTier: tiers.map((tier) => ({ tier, ...summarize(episodes.filter((item) => item.tier === tier),
      unmatched.filter((item) => item.tier === tier).length) })),
    // An unmatched incident cannot be assigned an injected episode length.
    byLength: tiers.flatMap((tier) => (['short', 'sustained'] as const).map((length) => {
      const { falseAlarms: _, ...summary } = summarize(episodes.filter((item) => item.tier === tier && item.length === length), 0);
      return { tier, length, ...summary };
    })),
  };
}

export function toolchain() {
  return { node: process.version, npm: /^npm\/([\d.]+)/.exec(process.env.npm_config_user_agent ?? '')?.[1] ?? null,
    os: `${platform()} ${release()} ${arch()}`, cpu: cpus()[0]?.model ?? null, logicalCpuCount: cpus().length,
    memoryGiB: Math.round(totalmem() / 2 ** 30) };
}

export type ScopeCounts = { owners: number; monitors: number; checks: number; slots: number; incidents: number; notifications: number };
export type SmokeRun = {
  mode: SchedulingMode; elapsedMs: number; simulatorRequests: number; counts: Array<{
    target: string; tier: Priority; checks: number; gaps: number;
  }>; duplicateRunIds: number | null; pendingSlots: number | null; error: string | null;
};
export type SmokeReport = {
  status: 'not-run' | 'passed' | 'failed'; config: typeof smokeConfig; runs: SmokeRun[];
  isolation?: { database: 'pulse_test'; redisDb: 1; beforeDb: ScopeCounts | null; afterDb: ScopeCounts | null;
    beforeKeys: number | null; afterKeys: number | null };
  toolchain?: ReturnType<typeof toolchain>; error?: string;
};

type Offline = ReturnType<typeof import('./compare.js').compare>;
type Report = { toolchain: ReturnType<typeof toolchain>; offline: Offline; smoke: SmokeReport };
const reportDirectory = new URL('../../docs/benchmarks/', import.meta.url);
const jsonFile = new URL('phase-11a.json', reportDirectory);

const display = (value: number | null) => value === null ? '—' : Number(value.toFixed(2)).toString();

function markdown(report: Report) {
  const { offline, smoke } = report;
  const order = offline.fixtures.contention;
  const text = [
    '# Phase 11A · Scheduling benchmark', '',
    '## Reproduce', '', 'Run from the repository root in Windows PowerShell.', '',
    '```powershell', 'npm.cmd run bench:test --workspace backend',
    `npm.cmd run bench:compare --workspace backend -- --seed ${offline.workload.seed}`,
    `npm.cmd run bench:compare --workspace backend -- --seed ${offline.workload.seed}`,
    'npm.cmd run typecheck --workspace backend', 'npm.cmd run build --workspace backend',
    'wsl -d Ubuntu -- redis-cli ping', 'npm.cmd run bench:smoke --workspace backend', 'git diff --check', '```', '',
    `Host ${report.toolchain.os}, ${report.toolchain.cpu}, ${report.toolchain.logicalCpuCount} logical CPUs, ${report.toolchain.memoryGiB} GiB RAM. Node ${report.toolchain.node}, npm ${report.toolchain.npm ?? 'unavailable'}.`, '',
    '## Offline model', '',
    `Workload v${offline.workload.version}, seed ${offline.workload.seed}. Configuration and frozen episodes are in [phase-11a.json](phase-11a.json).`, '',
    '```json', JSON.stringify(offline.config, null, 2), '```', '',
    '- Each mode started with the same staggered due times. Its healthy warm-up state was cloned for both 30-minute scenarios. All timestamps are virtual milliseconds. Episode times are relative to the measurement window.',
    '- A probe samples the target at start. Starts at onset fail and starts at the outage end succeed. The interval is half-open. Completions and gaps are counted at their own event time, so boundary-spanning attempts and completions can differ. Dispatch delay is start minus due; intervals use consecutive starts inside the window.',
    '- Production functions supply initial due times, next times, incident transitions and base ranks. The offline driver models the SQL aging rank, eligibility and missed-slot rule. Dispatch is instantaneous when a slot is free. It does not model production polling, rate limits, locks, leases, network, queueing infrastructure or database commits.',
    '- Each confirmation is matched at most once using its first failed probe start. A confirmation at or after the episode end is late and still counts as detected. Unmatched confirmations count as false alarms. Percentiles use nearest rank over detected episodes only.', '',
    '| Mode | Warm-up starts | Warm-up completions | Warm-up gaps | Minimum healthy Low streak |',
    '| --- | ---: | ---: | ---: | ---: |',
  ];
  for (const row of offline.warmup) text.push(`| ${row.mode} | ${row.total.attempts} | ${row.total.completions} | ${row.total.gaps} | ${row.minLowStreak} |`);
  text.push('', '| Scenario | Mode | Starts | Done | Gaps | Pending at end | Dispatch p95 ms |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const row of offline.runs) {
    const m = row.total;
    text.push(`| ${row.scenario} | ${row.mode} | ${m.attempts} | ${m.completions} | ${m.gaps} | ${m.inFlight + m.queued} | ${display(m.dispatchDelay.p95Ms)} |`);
  }
  text.push('', '| Scenario | Mode | Tier | Starts | Done | Gaps | In flight | Waiting | Dispatch p95 ms | Interval p50 / p95 ms |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of offline.runs) for (const m of row.byTier) {
    text.push(`| ${row.scenario} | ${row.mode} | ${m.tier} | ${m.attempts} | ${m.completions} | ${m.gaps} | ${m.inFlight} | ${m.queued} | ${display(m.dispatchDelay.p95Ms)} | ${display(m.intervals.p50Ms)} / ${display(m.intervals.p95Ms)} |`);
  }
  text.push('', '| Scenario | Critical savings | Standard savings | Low savings | Weighted overall savings |',
    '| --- | ---: | ---: | ---: | ---: |');
  for (const row of offline.savings) text.push(`| ${row.scenario} | ${[...row.byTier.map((tier) => tier.percent), row.overall.percent].map((value) => value === null ? '—' : `${display(value)}%`).join(' | ')} |`);
  text.push('', '| Mode | Outages injected | Detected | Missed | Late | False alarms | p95 ms (samples) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const row of offline.runs.filter(({ scenario }) => scenario === 'outages')) {
    const m = row.detection.total;
    text.push(`| ${row.mode} | ${m.injected} | ${m.detected} | ${m.missed} | ${m.late} | ${m.falseAlarms} | ${display(m.delay.p95Ms)} (${m.delay.samples}) |`);
  }
  text.push('', '| Mode | Tier / length | Injected | Detected | Missed | Late | p95 ms (samples) |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const row of offline.runs.filter(({ scenario }) => scenario === 'outages')) for (const m of row.detection.byLength) {
    text.push(`| ${row.mode} | ${m.tier} ${m.length} | ${m.injected} | ${m.detected} | ${m.missed} | ${m.late} | ${display(m.delay.p95Ms)} (${m.delay.samples}) |`);
  }
  text.push('', `The one-slot contention fixture dispatched FIXED as ${order.fixed.join(' → ')} and PRIORITY as ${order.priority.join(' → ')}. At ${offline.config.priorityAgingMs * 2} ms of waiting, Low tied a fresh Critical check on rank and won on its earlier due time. These slots are virtual.`,
    `The separate isolated-failure fixture opened ${offline.fixtures.singleFailure.opened} incidents after ${offline.fixtures.singleFailure.failedChecks} failed check and its healthy confirmation.`, '',
    'NFR targets remain unverified by the model. NFR-01 targets p95 under 15 s to an actual incident commit for sustained Critical outages. NFR-02 aims for zero sustained Critical misses and no incident from a single failure. NFR-03 concerns sustainable throughput and backlog. NFR-11 targets 30–50% fewer checks while meeting detection targets. Fewer requests can increase misses. The tables retain those trade-offs.', '',
    '## Live pipeline smoke', '', `Status **${smoke.status}**. This is a sequential wiring check using the guarded test database, an isolated Redis queue, one worker and the local seeded simulator. It does not measure adaptive savings, commit latency, queue delay or capacity.`, '',
    '```json', JSON.stringify(smoke.config, null, 2), '```', '');
  if (smoke.error) text.push(`Execution or cleanup issue. ${smoke.error}`, '');
  if (smoke.runs.length) {
    text.push('| Mode | Elapsed ms | Simulator requests | Critical / Standard / Low persisted checks | Gaps | Pending slots | Duplicate check run IDs |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const run of smoke.runs) {
      text.push(`| ${run.mode} | ${run.elapsedMs} | ${run.simulatorRequests} | ${run.counts.map((item) => item.checks).join(' / ') || '—'} | ${run.counts.length ? run.counts.reduce((n, item) => n + item.gaps, 0) : '—'} | ${display(run.pendingSlots)} | ${display(run.duplicateRunIds)} |`);
      if (run.error) text.push(``, `${run.mode} issue. ${run.error}`, '');
    }
  }
  if (smoke.isolation) text.push('', `Fixture-scope Redis keys before / after ${display(smoke.isolation.beforeKeys)} / ${display(smoke.isolation.afterKeys)}. Fixture-scope database rows before and after are recorded in JSON.`);
  return `${text.join('\n')}\n`;
}

async function readReport(): Promise<Report | undefined> {
  try { return JSON.parse(await readFile(jsonFile, 'utf8')) as Report; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function writeReport(report: Report) {
  await mkdir(reportDirectory, { recursive: true });
  await writeFile(jsonFile, `${JSON.stringify(report)}\n`);
  await writeFile(new URL('phase-11a.md', reportDirectory), markdown(report));
}

export async function saveOffline(offline: Offline) {
  const previous = await readReport();
  const smoke = previous && JSON.stringify(previous.offline) === JSON.stringify(offline) ? previous.smoke
    : { status: 'not-run' as const, config: smokeConfig, runs: [] };
  await writeReport({ toolchain: toolchain(), offline, smoke });
}

export async function requireOffline(seed: number) {
  const previous = await readReport();
  if (previous?.offline.workload.seed !== seed) throw new Error(`Generate the seed ${seed} offline report before running live smoke.`);
  return async (smoke: SmokeReport) => {
    await writeReport({ ...previous, smoke });
    if (JSON.stringify((await readReport())?.offline) !== JSON.stringify(previous.offline)) {
      throw new Error('The offline evidence changed during smoke.');
    }
  };
}
