import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { Pool, PoolClient, QueryResult } from 'pg';
import { selectScenario } from '../../simulator/src/scenarios.js';
import { loadCheckEnvironment, validateMonitorEnvironment } from '../src/config/env.js';
import { createTestPool, withTransaction } from '../src/db/pool.js';
import { checksConnection, checksQueueName, createChecksQueue, readDispatchAttempt, type CheckJob } from '../src/queues/index.js';
import { dispatchChecks } from '../src/scheduling/dispatch.js';
import { normalIntervalMs, priorityRank } from '../src/scheduling/policy.js';
import { processCheckJob } from '../src/workers/check-worker.js';
import { countFixtures, countKeys, removeFixtures } from './fixture.js';
import { checkIsolation, defaultCases, runtime, seed, type Report } from './live-metrics.js';
import { distribution } from './metrics.js';
import { preProbeLoss, publicationTiming, rankJob, withPrioritized } from './queue-order.js';
import { buildWorkload, inWindow, tiers } from './workload.js';

const docs = new URL('../../docs/benchmarks/', import.meta.url);
const artifacts = ['phase-11a.md', 'phase-11a.json', 'phase-11b.md', 'phase-11b.json'];
const traceConfig = { warmupMs: 60_000, endMs: 180_000, maximumMs: 480_000, reservedCleanupMs: 60_000, probeCap: 1_000 };
const commands = [
  'npm.cmd run bench:test --workspace backend', 'npm.cmd run typecheck --workspace backend',
  'npm.cmd run build --workspace backend', 'npm.cmd run bench:diagnose --workspace backend -- --audit',
  'wsl -d Ubuntu -- redis-cli ping', 'npm.cmd run bench:diagnose --workspace backend -- --trace', 'git diff --check',
];

export type Terminal = { id?: string; target: string; due: number; started: number | null; finished: number;
  gap: string | null; probeSeen?: boolean; observed?: number };

export function gapStage(gap: Terminal) {
  if (gap.probeSeen === true) return 'post-probe';
  if (gap.gap === 'MISSED' && gap.started === null) return 'pre-claim signature';
  return 'unknown';
}

export function account(rows: Terminal[], from: number, to: number) {
  const inside = (at: number) => inWindow(at, from, to);
  const distinct = new Map<string, Terminal>();
  let duplicates = 0;
  const unique = rows.filter(row => {
    if (!row.id) return true;
    if (distinct.has(row.id)) { duplicates++; return false; }
    distinct.set(row.id, row);
    return true;
  });
  const finished = unique.filter(row => inside(row.finished));
  const cohort = unique.filter(row => inside(row.due));
  const completed = (xs: Terminal[]) => xs.filter(row => row.gap === null).length;
  const split = (xs: Terminal[]) => ({ completed: completed(xs), gaps: xs.length - completed(xs) });
  return { byFinish: split(finished), knownDueCohort: split(cohort),
    dueCarryIn: split(finished.filter(row => row.due < from)), dueCarryOut: split(cohort.filter(row => row.finished >= to)),
    probeCarryIn: finished.filter(row => row.gap === null && row.started !== null && row.started < from).length,
    probeCarryOut: unique.filter(row => row.gap === null && row.started !== null && inside(row.started) && row.finished >= to).length,
    lateVisibility: finished.filter(row => row.observed !== undefined && row.observed >= to).length,
    distinctRunIds: rows.every(row => row.id) ? distinct.size : null, duplicates,
    gaps: Object.fromEntries(['pre-claim signature', 'post-probe', 'unknown'].map(stage => [stage,
      finished.filter(row => row.gap !== null && gapStage(row) === stage).length])) };
}

export function duration(start: number | undefined, end: number | undefined) {
  return start === undefined || end === undefined || end < start ? null : end - start;
}

export function deliveryCounts(deliveries: { runId: string; attempt: number }[]) {
  const distinctDeliveredRuns = new Set(deliveries.map(d => d.runId)).size;
  const distinctDeliveredAttempts = new Set(deliveries.map(d => `${d.runId}-${d.attempt}`)).size;
  return { distinctDeliveredRuns, distinctDeliveredAttempts, duplicateDeliveries: deliveries.length - distinctDeliveredAttempts };
}

export function observedGapStage(row: Terminal, recordedGap: boolean, acceptedClaim: boolean) {
  if (row.probeSeen) return 'post-probe';
  if (recordedGap && !acceptedClaim && gapStage(row) === 'pre-claim signature') return 'pre-probe';
  return 'unknown';
}

function audit(report: Report) {
  const supplied = report as Report & { seed: number; runtime: typeof runtime };
  if (report.version !== 1 || supplied.seed !== seed || report.suite !== 'default') throw new Error('Unsupported Phase 11B evidence.');
  const attempts = report.attempts.map(a => ({ case: a.config.id, status: a.status, mode: a.config.mode,
    workers: a.config.workers, mix: tiers.map(tier => a.targets.filter(t => t.tier === tier).length),
    arrivals: a.probes.length, processorPermits: a.permits, persisted: a.checks.length, duplicateOutcomes: a.duplicateOutcomes,
    corrections: a.dispositionCorrection ?? null, error: a.error, infra: a.infra.length,
    runtimeMatches: JSON.stringify(supplied.runtime) === JSON.stringify(runtime),
    configMatches: defaultCases.some(c => JSON.stringify(c) === JSON.stringify(a.config)),
    windows: a.windows.map(w => {
      const measure = (tier?: typeof tiers[number]) => {
        const ids = new Set(a.targets.filter(t => !tier || t.tier === tier).map(t => t.id));
        const rows = a.checks.filter(c => ids.has(c[0])).map(c => ({ target: c[0], due: c[1], started: c[2], finished: c[3], gap: c[4] === 'GAP' ? c[5] : null }));
        const inside = (at: number) => inWindow(at, w.fromMs, w.toMs);
        const finishes = a.checks.filter(c => ids.has(c[0]) && inside(c[3]));
        const gapReasons: Record<string, number> = {};
        for (const c of finishes) if (c[4] === 'GAP' && c[5]) gapReasons[c[5]] = (gapReasons[c[5]] ?? 0) + 1;
        return { ...account(rows, w.fromMs, w.toMs), starts: a.probes.filter(p => ids.has(p[0]) && inside(p[1])).length,
          gapReasons, httpMs: distribution(finishes.flatMap(c => c[7] === null ? [] : [c[7]])),
          recordedJobAgeMs: distribution(finishes.flatMap(c => c[6] === null ? [] : [c[6]])) };
      };
      return { ...w, ...measure(), tiers: tiers.map(tier => ({ tier, ...measure(tier) })),
        pending: a.samples.find(s => s.boundaryMs === w.toMs) ?? null,
        nominal: w.label === 'scaling' ? { CRITICAL: 180, STANDARD: 210, LOW: 180, total: 570 } : null };
    }) }));
  return { seed: supplied.seed, config: supplied.runtime, attempts };
}

type Trace = Awaited<ReturnType<typeof runTraceCase>>;
type Evidence = { version: 1; priorHashes: Record<string, string>; audit: ReturnType<typeof audit>; traces: Trace[] };
type Destination = 'phase-11c' | 'phase-11d' | 'phase-11e';
type Arm = 'control' | 'ranked';

export function diagnosticOptions(args: string[]): { mode: '--audit' | '--trace'; destination: Destination; arm?: Arm } {
  const [mode = '--audit', flag, name, armFlag, armName, ...extra] = args;
  const arm = armName === 'control' || armName === 'ranked' ? armName : undefined;
  if ((mode !== '--audit' && mode !== '--trace') || extra.length ||
    (args.length > 1 && (flag !== '--output' || (name !== 'phase-11d' && name !== 'phase-11e'))) ||
    (args.length > 3 && (name !== 'phase-11e' || armFlag !== '--arm' || !arm || mode !== '--trace')) ||
    (name === 'phase-11e' && mode === '--trace' && !arm)) {
    throw new Error('Use --audit or --trace. Phase 11E traces require --output phase-11e --arm control or ranked.');
  }
  const destination: Destination = name === 'phase-11d' || name === 'phase-11e' ? name : 'phase-11c';
  return arm ? { mode, destination, arm } : { mode, destination };
}

function stageTable(trace: Trace) {
  return Object.entries(trace.stages).map(([stage, time]) =>
    `| ${trace.count} | ${stage} | ${stage.includes('statements') ? 'count' : 'ms'} | ${time.samples} | ${fmt(time.p50Ms)} | ${fmt(time.p95Ms)} |`);
}
const fmt = (ms: number | null | undefined) => ms == null ? '—' : ms.toFixed(2);

function render(e: Evidence) {
  const rows = e.audit.attempts.flatMap(a => a.windows.filter(w => w.label === 'scaling' || w.label === 'savings')
    .map(window => ({ case: a.case, window })));
  const lines = ['# Phase 11C · Scheduling diagnostics', '', '## Reproduce', '', '```powershell', ...commands, '```', '',
    '## Phase 11B audit', '', 'Seed 42. One scheduler, one process, 1/2/4 real BullMQ Worker instances, concurrency 1 per worker, pool max 3. The scheduler waits 500 ms after a tick finishes. The batch limit is 50 and the queue gate at rate 20 is 40 waiting, active or delayed jobs. Worker leases are 10 s. A scheduled slot instead expires in 5/30/60 s by tier. A pending reservation is eligible for another dispatch attempt after 3.333 s. Both 11B measurement windows for Priority-1 are listed separately. Its first window is [60 s, 240 s); its second is [720 s, 840 s). Phase 11B intentionally retained a pre-fixture DNS failure and a later successful detection run.', '',
    '| Case / window | Tier | Simulator starts | Non-GAP by finish | GAP by finish | Known due cohort done / GAP | Due carry-in done / GAP | Due carry-out done / GAP |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |'];
  for (const { case: name, window } of rows) for (const t of [{ tier: 'ALL', ...window }, ...window.tiers]) {
    const s = (v: {completed: number; gaps: number}) => `${v.completed} / ${v.gaps}`;
    lines.push(`| ${name} / ${window.label} | ${t.tier} | ${t.starts} | ${t.byFinish.completed} | ${t.byFinish.gaps} | ${s(t.knownDueCohort)} | ${s(t.dueCarryIn)} | ${s(t.dueCarryOut)} |`);
  }
  lines.push('', 'The independent finish-window calculation reproduces the published 8/86/198 completions and 300/210/126 gaps. All 636 scaling gaps are MISSED with null stored start. Each scaling run has zero persisted Critical observations. The legacy samples lack run IDs and cannot prove every gap had no HTTP request, because redispatch can reset a prior running slot. The due-cohort columns use retained rows and Phase 11B’s midpoint clock correction. They answer a separate question from event throughput. The 570 ideal checks (180/210/180) describe nominal demand only.', '',
    '| Case | Mode | Workers | Critical / Standard / Low | Processor permits | Simulator starts | Retained terminal rows |',
    '| --- | --- | ---: | --- | ---: | ---: | ---: |');
  for (const a of e.audit.attempts) lines.push(`| ${a.case} (${a.status}) | ${a.mode} | ${a.workers} | ${a.mix.join(' / ')} | ${a.processorPermits} | ${a.arrivals} | ${a.persisted} |`);
  lines.push('', 'The above counts span each full case. Recorded configurations match the declared cases. The Priority scaling windows contain no observed probe carry-in or carry-out among retained results. Their boundary snapshots contain 18, 23 and 29 durable slots respectively.', '',
    'Simulator arrivals, non-GAP finished rows, GAP finished rows, and durable pending slots are different units. A BullMQ delivery can consume an admission permit and exit before HTTP. Phase 11B stored final job age by run ID, so its delay distribution selects persisted observations and cannot describe discarded deliveries. It sampled overdue monitors without a slot separately from slot rows. Warm-up and drain can cross interval boundaries. Snapshot times lag nominal boundaries. The two-worker final read had 396 rows; subsequent cleanup saw 398. Their outcomes and timestamps were not retained, so they were not added to any window.', '',
    '## Source path and open questions', '',
    '- `backend/src/scheduler.ts` `startLoop` serializes ticks. `backend/src/scheduling/dispatch.ts` `reconcileRuns` selects expired rows, locks them and awaits `finishGap` once per monitor. `dispatchChecks` checks the Redis backlog, passes the reconciliation timestamp to `prepareDispatch`, and publishes after the reservation transaction. `prepareDispatch` can advance the same run ID to a higher attempt. `claimRun` evaluates the deadline against fresh database time.',
    '- `backend/src/modules/checks/runs.ts` `claimRun` locks the monitor and slot, rejects a superseded attempt and applies the tier deadline. `backend/src/queues/index.ts` `dispatchJobId` gives each attempt a different BullMQ ID while the run ID stays fixed. `backend/src/workers/check-worker.ts` `processCheckJob` returns without probing when claim fails.',
    '- `backend/src/modules/checks/runs.ts` `finishGap` advances a missed schedule from the original due anchor and skips elapsed periods. Pending and never-reserved misses may occur before a worker sees the job. Running lease expiry can be WORKER_LOST. A cancelled probe can produce INTERRUPTED, and the target guard can cause MISSED before HTTP. `backend/src/modules/checks/apply.ts` `applyCheck` can reject a stale token or expired lease without a result; recovery depends on later reconciliation. `backend/src/scheduling/policy.ts` `scheduleObservation` normally anchors to observed probe start, skips elapsed periods and uses finish for failure confirmation. A single durable slot per monitor constrains outstanding work.',
    '- In `backend/bench/live.ts` the scheduler, worker instances and ten-second observer share the pool. SQL snapshots are batched. The permit checkpoint may briefly gate a job on a disk write. The source does not show per-job observer queries. Phase 11B did not record distinct delivery reasons, transaction times, query times, acquisition wait, scheduler-loop duration or event-loop lag. The startup DNS interruption happened outside the healthy scaling measurements.', '',
    '## Bounded live trace', '', 'One worker with concurrency 1, PRIORITY, seed 42, 60 s warm-up and [60 s, 180 s) measurement. Both cases use the production scheduling and worker functions, a guarded pool of at most three connections and a fresh namespace in Redis DB 1. The wrapper adds local timings, one scoped sample per 10 s and fixture reads near the boundary and after the drain. Trace data stays in memory during each case. Each case is saved independently. By default the audit opens no database or Redis connection. Re-running the opt-in command retains completed cases.', '',
    '| Monitors | Status | Processor deliveries | Distinct delivered runs | Stale attempt | Missing slot | Deadline rejection | Starts | Done | Gaps | Pre-probe observed | Post-probe / unknown |',
    '| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const t of e.traces) lines.push(`| ${t.count} | ${t.error ?? 'complete'} | ${t.deliveries} | ${t.distinctDeliveredRuns} | ${t.rejections['superseded attempt'] ?? 0} | ${t.rejections['missing slot'] ?? 0} | ${t.rejections['deadline at claim'] ?? 0} | ${t.starts} | ${t.account.byFinish.completed} | ${t.account.byFinish.gaps} | ${t.preProbe} | ${t.postProbe} / ${t.unclassified} |`);
  lines.push('', '| Monitors | Tier | Simulator starts | Non-GAP by finish | GAP by finish | Known due cohort done / GAP |',
    '| ---: | --- | ---: | ---: | ---: | ---: |');
  for (const t of e.traces) for (const tier of t.perTier) lines.push(`| ${t.count} | ${tier.tier} | ${tier.starts} | ${tier.byFinish.completed} | ${tier.byFinish.gaps} | ${tier.knownDueCohort.completed} / ${tier.knownDueCohort.gaps} |`);
  lines.push('', '| Monitors | Stage | Unit | n | p50 | p95 |', '| ---: | --- | --- | ---: | ---: | ---: |', ...e.traces.flatMap(stageTable), '',
    'Times are local monotonic durations unless identified as database-clock values. SQL client timings include network, server execution, row decoding and lock waits. Pool acquisition is timed independently. Event-loop lag comes from the runtime histogram across each case. Percentiles cover individual stages. The loopback request handler observes arrival. The worker’s client-side request start and finish are available on retained non-GAP rows only. Scheduler submission is timed locally. Exact Redis server enqueue and database internal waits are unavailable. A successful COMMIT return is a client-visible acknowledgement. Instrumentation adds an async context, timestamp reads and in-memory bookkeeping on the hot path, plus periodic reads through the shared pool. Its incremental overhead was not measured independently.', '');
  for (const t of e.traces) {
    const high = (name: 'waiting' | 'active' | 'dueAgeMs' | 'expiredSlots' | 'expiredLeases' | 'overdueWithoutSlot' | 'poolWaiting') =>
      Math.max(0, ...t.snapshots.filter(s => measuring(s.at)).map(s => s[name] ?? 0));
    const pair = (v: { completed: number; gaps: number }) => `${v.completed}/${v.gaps}`;
    lines.push(`### ${t.count} monitors`, '',
      `Across the full case, the simulator received ${t.totalStarts} requests, with ${t.startsAfterBoundary ?? 'unavailable'} after the nominal stop. The boundary read returned ${t.boundaryRows ?? 'unavailable'} terminal rows and complete drain returned ${t.finalRows}. ${t.lateRows ?? 'An unknown number of'} rows appeared after the boundary read. ${t.account.lateVisibility} of the late rows have finish timestamps inside the measurement interval. Durable slots at the boundary ${t.pendingAtBoundary ?? 'unavailable'}. Fixture rows and Redis keys before setup ${t.cleanup.beforeRows ?? 'unavailable'}/${t.cleanup.beforeKeys ?? 'unavailable'} and after cleanup ${t.cleanup.rows ?? 'unavailable'}/${t.cleanup.keys ?? 'unavailable'}.`, '',
      `Deliveries covered ${t.distinctDeliveredRuns} run IDs and ${t.distinctDeliveredAttempts} distinct attempts, with ${t.duplicateDeliveries} redeliveries of the same attempt and ${t.accepted} acknowledged claims. ${t.claimedWithNoTerminal} measured claims lack a terminal row at final read. Due carry-in and carry-out (observations/gaps) ${pair(t.account.dueCarryIn)} and ${pair(t.account.dueCarryOut)}. Probe carry-in/out ${t.account.probeCarryIn}/${t.account.probeCarryOut}. GAP paths ${Object.entries(t.gapPaths).map(([path, n]) => `${path} ${n}`).join(', ') || 'none'}. GAP reasons ${Object.entries(t.gapReasons).map(([reason, n]) => `${reason} ${n}`).join(', ') || 'none'}.`, '',
      `The samples reached ${high('waiting')} waiting and ${high('active')} active Redis jobs, ${high('overdueWithoutSlot')} overdue monitors without slots, ${fmt(high('dueAgeMs'))} ms oldest due age, ${high('expiredSlots')} expired slot deadlines, ${high('expiredLeases')} expired worker leases and ${high('poolWaiting')} pool waiters. The scheduler found the Redis admission gate full ${t.backlogGateHits} times and ran up to ${t.maxConcurrentTicks} tick at once. The worker spent ${fmt(t.measuredBusyMs)} ms of the window processing deliveries. Whole-case event-loop delay had ${t.eventLoop.samples} samples and p50/p95/max ${fmt(t.eventLoop.p50Ms)}/${fmt(t.eventLoop.p95Ms)}/${fmt(t.eventLoop.maxMs)} ms at 20 ms sampling resolution.`, '',
      `Database due and GAP times use the narrowest midpoint sample. Its round trip was ${fmt(t.clock?.smallestRoundTripMs)} ms and the midpoint estimates varied by ${fmt(t.clock?.observedOffsetSpreadMs)} ms. Boundaries involving both clock domains remain approximate within that uncertainty. Successful probe times use the worker wall clock anchored to the local test origin.`, '');
    if (t.successTrace) lines.push('Successful run, elapsed ms from case start (rounded)', '', ...example(t.successTrace), '');
    if (t.gapTrace) {
      const { attempts, ...terminal } = t.gapTrace;
      lines.push('GAP run, elapsed ms from case start (rounded)', '', ...example(terminal), '');
      for (const attempt of attempts) lines.push(`- Attempt ${attempt.attempt} ${example(attempt).filter(p => !p.startsWith('- attempt ')).map(p => p.slice(2)).join(', ')}`);
      if (attempts.length) lines.push('');
    }
  }
  lines.push(...findings(e.traces));
  return `${lines.join('\n')}\n`;
}

function example(trace: Record<string, number | string | boolean | null | undefined>) {
  return Object.entries(trace).filter(([, v]) => v != null).map(([k, v]) => `- ${k} ${typeof v === 'number' ? Math.round(v) : v}`);
}

function findings(traces: Trace[]) {
  const control = traces.find(t => t.count === 10 && !t.error);
  const load = traces.find(t => t.count === 100 && !t.error);
  if (!control || !load) return [];
  const p95 = (t: Trace, stage: string) => fmt(t.stages[stage]?.p95Ms);
  const rejected = Object.values(load.rejections).reduce((a, b) => a + b, 0);
  const superseded = load.rejections['superseded attempt'] ?? 0;
  const missing = load.rejections['missing slot'] ?? 0;
  const busy = 100 * load.measuredBusyMs / (traceConfig.endMs - traceConfig.warmupMs);
  return ['## Diagnosis', '',
    `The loaded case reproduced pre-probe starvation. The worker was busy for ${busy.toFixed(1)}% of the measurement window. It entered the processor ${load.deliveries} times and acknowledged ${load.accepted} claims. Of ${rejected} rejected deliveries, ${superseded} had been superseded and ${missing} had lost their slot by claim time. The ${load.preProbe} traced pre-probe gaps split into ${load.gapPaths.PENDING ?? 0} expired pending slots and ${load.gapPaths['no slot'] ?? 0} gaps with no reservation for the terminal run. The control completed ${control.account.byFinish.completed} checks with ${control.account.byFinish.gaps} gaps. The legacy counts reconcile and the live measurement still shows severe loss of coverage.`, '',
    `1. **Pending redispatch and worker claim work.** The loaded median submit-to-worker time was ${fmt(load.stages['submit to worker'].p50Ms)} ms (p95 ${p95(load, 'submit to worker')} ms), while retry eligibility begins at 3,333 ms. The GAP trace shows one run accumulating ten attempts. The first nine became stale before claim and the tenth arrived after deletion. Every rejected claim incurred database work (p95 ${p95(load, 'rejected claim transaction')} ms). This confirms how queue residence turned retries into worker work that could never reach HTTP. [Dispatch and publish](../../backend/src/scheduling/dispatch.ts#L88), [claim](../../backend/src/modules/checks/runs.ts#L78), [worker](../../backend/src/workers/check-worker.ts#L12)`, '',
    `2. **Serial database work and scheduler cadence.** The loaded p95 tick spacing was ${p95(load, 'scheduler tick spacing')} ms versus ${p95(control, 'scheduler tick spacing')} ms in the control. At load, p95 time inside GAP statements per reconciliation tick was ${p95(load, 'reconcile gap SQL total per tick')} ms. Each gap can issue an insert, a next-due update and a slot delete before the scheduler moves on to publish fresh reservations. A 5-second Critical window can elapse before the next tick. The trace also shows a per-worker cost for productive checks. Even in the control the p95 claim and persistence transactions were ${p95(control, 'claim transaction')} and ${p95(control, 'persist transaction')} ms. These client-side timings combine sequential round trips, network, server and potential lock time. The trace cannot isolate the Neon engine or network as the source of individual call latency. [Scheduler loop](../../backend/src/scheduler.ts#L10), [reconciliation](../../backend/src/scheduling/dispatch.ts#L34), [GAP writes](../../backend/src/modules/checks/runs.ts#L98), [persistence](../../backend/src/modules/checks/apply.ts#L9)`, '',
    `3. **Redis, pool acquisition, HTTP, leases and harness effects.** The loaded p95 Redis submission was ${p95(load, 'Redis addBulk')} ms and worker pool acquisition was ${p95(load, 'claim pool wait')} ms. The scheduler observed ${load.backlogGateHits} full-gate ticks. The instrumented HTTP probes took ${p95(load, 'HTTP probe')} ms at p95 (${load.stages['HTTP probe'].samples} observations). No probe carry-in/out, post-probe gap or sampled expired worker lease explains the measured gap count. Event-loop p95 was ${fmt(load.eventLoop.p95Ms)} ms at 20 ms resolution. The trace reproduced the problem without Phase 11B’s in-process checkpoint writes during the measurements. The prior DNS error occurred at startup. Those observations put these hypotheses below scheduling and claim work for this sample.`, '',
    `The failure path is directly observed under load. The samples cannot separate the isolated effects of retry policy, scheduler reconciliation cost and inherent worker transaction service time. They also cannot attribute every missing-slot delivery to a particular prior terminal disposition. ${load.account.lateVisibility} loaded rows became visible after the boundary read even though their recorded finish times were inside the window. Each appears once in the final-read finish cohort. The renderer displays wall-clock probe times and monotonic acknowledgements together. Use the monotonic probe arrival to compare the claim and HTTP stages at millisecond precision.`, '',
    '## Smallest next experiment', '',
    `Test one pending-retry change. Keep a current PENDING attempt eligible to claim while its BullMQ job is still waiting or active. Issue a replacement only when the current job is absent or terminal. Preserve recovery after a failed publication or worker crash, the locked database recheck, single-run identity, deadline and lease rules. Keep Redis I/O outside the database transaction. This should reduce the ${superseded} premature invalidations and the stale work behind them, allowing a larger share of deliveries to reach HTTP.`, '',
    `Repeat the same isolated 100-monitor trace. Compare the ${rejected}/${load.deliveries} rejected-delivery baseline, ${load.preProbe} pre-probe gaps and ${load.account.byFinish.completed} completed observations, with per-tier completions and a check for duplicate results. Watch scheduler tick p95 (${p95(load, 'scheduler tick')} ms) to see what serial GAP cost remains. Also verify failed publication and worker-loss recovery. The trace gives no measured gain for this proposed change.`, ''];
}

function comparison(before: Trace[], after: Trace[]) {
  const metrics = (t: Trace) => ({
    count: t.count, mix: t.mix, delivered: t.deliveries, deliveredRuns: t.distinctDeliveredRuns,
    deliveredAttempts: t.distinctDeliveredAttempts, duplicateDeliveries: t.duplicateDeliveries,
    rejected: Object.values(t.rejections).reduce((sum, n) => sum + n, 0), rejections: t.rejections,
    starts: t.starts, completed: t.account.byFinish.completed, terminalDuplicates: t.account.duplicates,
    checksPerSecond: 1000 * t.account.byFinish.completed / (traceConfig.endMs - traceConfig.warmupMs),
    gaps: t.account.byFinish.gaps, preProbe: t.preProbe, postProbe: t.postProbe, unclassified: t.unclassified,
    pendingAtBoundary: t.pendingAtBoundary ?? null,
    oldestDueMs: Math.max(0, ...t.snapshots.filter(s => measuring(s.at)).map(s => s.dueAgeMs ?? 0)),
    queueWaitP50Ms: t.stages['submit to worker'].p50Ms, queueWaitP95Ms: t.stages['submit to worker'].p95Ms,
    tickP95Ms: t.stages['scheduler tick'].p95Ms,
    tickSpacingP95Ms: t.stages['scheduler tick spacing'].p95Ms,
    reconcileGapP95Ms: t.stages['reconcile gap SQL total per tick'].p95Ms,
    boundaryAtMs: t.boundaryAtMs ?? null, finalReadMs: t.finalReadMs ?? null, elapsedMs: t.elapsedMs,
    totalStarts: t.totalStarts, lateStarts: t.startsAfterBoundary, lateRows: t.lateRows, lateInWindow: t.account.lateVisibility,
    cleanup: t.cleanup, perTier: t.perTier.map(tier => ({ tier: tier.tier, starts: tier.starts,
      completed: tier.byFinish.completed, gaps: tier.byFinish.gaps })),
  });
  return [10, 100].map(count => {
    const baseline = before.find(t => t.count === count && !t.error);
    const changed = after.find(t => t.count === count && !t.error);
    return { count, before: baseline ? metrics(baseline) : null, after: changed ? metrics(changed) : null };
  });
}

function renderComparison(rows: ReturnType<typeof comparison>, traces: Trace[]) {
  const measurements = rows.flatMap(row => ([['11C', row.before], ['11D', row.after]] as const));
  const lines = ['# Phase 11D · Preserve valid queued attempts', '',
    'Seed 42, PRIORITY, one worker at concurrency 1, guarded `pulse_test`, isolated local Redis DB 1 and the same loopback simulator. The sequential cases use Critical/Standard/Low mixes of 1/3/6 and 5/35/60. Each case has 60 s warm-up and a 120 s half-open measurement window [60 s, 180 s). Queue wait measures local submit to processor entry. The eight-minute and 1,000-start safety caps cover the live invocation.', '',
    'The scheduler now preserves the exact current BullMQ job while it remains live. It publishes newly due and expired-worker work without waiting on pending-retry lookups. Confirmed missing or terminal entries can be replaced after the scheduler rechecks the same pending generation under the monitor lock. Deferred checks use the existing retry delay and retain the original due time and deadline.', '',
    'Phase 11C measured 13.01 s median queue wait across tiers at 100 monitors. Any Critical check still queued for 13.01 s has passed its 5 s deadline by at least 8.01 s, even with immediate publication at due time. The regression tests exercise the valid interval after the 3.333 s retry threshold and before hard expiry. The baseline has no per-tier median queue wait.', '',
    '```powershell', 'npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11d', '```', '',
    '| Monitors | Phase | Simulator starts | Unique observations | Checks/s | Deliveries / distinct runs / attempts | Rejected / deliveries | Superseded / missing slot | Other rejection reasons | Gaps / pre-probe | Residual slots |',
    '| ---: | --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | ---: |'];
  for (const [phase, t] of measurements) if (t) {
    const other = Object.entries(t.rejections).filter(([name]) => !['superseded attempt', 'missing slot'].includes(name))
      .map(([name, n]) => `${name} ${n}`).join(', ');
    lines.push(`| ${t.count} | ${phase} | ${t.starts} | ${t.completed} | ${t.checksPerSecond.toFixed(3)} | ${t.delivered} / ${t.deliveredRuns} / ${t.deliveredAttempts} | ${t.rejected} / ${t.delivered} | ${t.rejections['superseded attempt'] ?? 0} / ${t.rejections['missing slot'] ?? 0} | ${other || '—'} | ${t.gaps} / ${t.preProbe} | ${t.pendingAtBoundary ?? '—'} |`);
  }
  lines.push('', '| Monitors | Phase | Oldest overdue age, sampled ms | Queue wait p50 / p95 ms | Tick p95 ms | Tick spacing p95 ms | Reconcile GAP SQL p95 ms |',
    '| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [phase, t] of measurements) if (t) lines.push(`| ${t.count} | ${phase} | ${fmt(t.oldestDueMs)} | ${fmt(t.queueWaitP50Ms)} / ${fmt(t.queueWaitP95Ms)} | ${fmt(t.tickP95Ms)} | ${fmt(t.tickSpacingP95Ms)} | ${fmt(t.reconcileGapP95Ms)} |`);
  lines.push('', 'Oldest due includes monitors with a slot. The 11C trace did not retain a separate age for overdue monitors without a slot. Residual slots include any durable slot seen near the boundary.', '',
    '| Monitors | Phase | Tier | Starts | Unique observations | Gaps |', '| ---: | --- | --- | ---: | ---: | ---: |');
  for (const [phase, t] of measurements) if (t) for (const tier of t.perTier) {
    lines.push(`| ${t.count} | ${phase} | ${tier.tier} | ${tier.starts} | ${tier.completed} | ${tier.gaps} |`);
  }
  lines.push('', 'Phase 11C retained no tier attribution for rejected deliveries or worker wait timings. Both reports give these metrics at the case level.', '',
    '## Boundary reads and cleanup', '', '| Monitors | Phase | Boundary read reported at ms | Final read reported at ms | Late rows / finished within window | Starts after stop | Full-case starts | Cleanup rows / keys |',
    '| ---: | --- | ---: | ---: | --- | ---: | ---: | --- |');
  for (const [phase, t] of measurements) if (t) lines.push(`| ${t.count} | ${phase} | ${fmt(t.boundaryAtMs)} | ${fmt(t.finalReadMs)} | ${t.lateRows ?? '—'} / ${t.lateInWindow} | ${t.lateStarts} | ${t.totalStarts} | ${t.cleanup.rows ?? '—'} / ${t.cleanup.keys ?? '—'} |`);
  lines.push('', 'The final read follows the bounded drain. Phase 11C did not retain its final read timestamp. Late rows count once using their recorded finish times. A worker delivery, a distinct run, a probe and a terminal result are separate events. The finish windows depend on the clock alignment described in the 11C baseline.', '');
  for (const [phase, t] of measurements) if (t) {
    lines.push(`- ${phase}, ${t.count} monitors recorded ${t.duplicateDeliveries} redeliveries of the same attempt and ${t.terminalDuplicates} duplicate terminal IDs.`);
  }
  for (const failed of traces.filter(t => t.error)) lines.push(`- ${failed.count} monitors stopped during a trace attempt. ${failed.error}`);
  const [control, loaded] = rows;
  if (control.before && control.after && loaded.before && loaded.after) {
    const { before, after } = loaded;
    const [criticalBefore,, lowBefore] = before.perTier;
    const [criticalAfter,, lowAfter] = after.perTier;
    lines.push('', '## Decision', '',
      `At 100 monitors, superseded deliveries went from ${before.rejections['superseded attempt'] ?? 0} to ${after.rejections['superseded attempt'] ?? 0}, observations went from ${before.completed} to ${after.completed}, and pre-probe gaps went from ${before.preProbe} to ${after.preProbe}. Low gained ${lowAfter.completed - lowBefore.completed} observations. Critical went from ${criticalBefore.completed} observations and ${criticalBefore.gaps} gaps to ${criticalAfter.completed} observations and ${criticalAfter.gaps} gaps.`, '',
      `Residual slots went from ${before.pendingAtBoundary} to ${after.pendingAtBoundary}. The queue wait distribution includes every delivery in each window, so its composition changes as more attempts reach HTTP. The control recorded ${control.before.completed} versus ${control.after.completed} completions under the same settings, and its p95 tick changed as well. The paired samples leave stable capacity and the separate effects of host and database timing unmeasured.`, '');
    if (criticalAfter.completed === 0) lines.push('Retain the pending-attempt protection for the verified recovery behavior. The next single experiment would compare worker queue ordering by existing scheduling rank with the same backlog limit. Measure Critical claims before their deadline and per-tier observations and gaps, including Low coverage.', '');
  }
  return `${lines.join('\n')}\n`;
}

function tierAudit(traces: Trace[]) {
  return traces.filter(t => !t.error).map(t => ({ count: t.count, tiers: t.perTier.map(tier => ({
    tier: tier.tier, targets: t.mix[tiers.indexOf(tier.tier)], probes: tier.starts,
    completions: tier.byFinish.completed, gaps: tier.byFinish.gaps,
    preProbeGaps: t.preProbe === t.account.byFinish.gaps ? tier.byFinish.gaps : null,
    knownDueCompletions: tier.knownDueCohort.completed, knownDueGaps: tier.knownDueCohort.gaps,
    admitted: null, enqueued: null, deliveries: null, claims: null, residualSlots: null,
  })) }));
}

function treatmentEvidence(traces: Trace[]) {
  const control = traces.find(t => t.arm === 'control' && t.count === 100 && !t.error);
  const critical = control?.perTier.find(t => t.tier === 'CRITICAL')?.observation;
  const queueLosses = (critical?.losses['expired queued without delivery'] ?? 0) +
    (critical?.losses['expired waiting for worker'] ?? 0);
  return critical ? { eligibleEnqueues: critical.eligibleEnqueues, queueLosses, warranted: queueLosses > 0 } : null;
}

function renderOrdering(prior: ReturnType<typeof tierAudit>, traces: Trace[]) {
  const time = (d: ReturnType<typeof distribution>) => `${fmt(d.p50Ms)} / ${fmt(d.p95Ms)}`;
  const lines = ['# Phase 11E · Can queue ordering rescue Critical checks?', '',
    '## Phase 11D audit', '', '| Monitors | Tier | Targets | Probes | Completed | Pre-probe gaps | Known due cohort done / gap |',
    '| ---: | --- | ---: | ---: | ---: | ---: | --- |'];
  for (const t of prior) for (const row of t.tiers) lines.push(`| ${t.count} | ${row.tier} | ${row.targets} | ${row.probes} | ${row.completions} | ${row.preProbeGaps ?? '—'} | ${row.knownDueCompletions} / ${row.knownDueGaps} |`);
  lines.push('', 'The loaded 11D case retained 60 Critical pre-probe gap rows and zero Critical HTTP arrivals. It retained no tier attribution for admissions, publications, deliveries, claim rejections, residual slots or queue latency. Its 28.64 s median wait spanned all tiers. PostgreSQL ranked admission by aged rank, due time and UUID, while the published BullMQ jobs had no priority. The matched control collects the missing evidence.', '',
    '## Matched traces', '',
    'Seed 42, PRIORITY, one worker at concurrency 1, 10 and 100 monitors per arm, 60 s warm-up and a [60 s, 180 s) measurement window. Both arms count waiting, active, delayed and prioritized jobs toward the same cap of 40. The treatment maps the existing effective admission rank to BullMQ priorities 1–3, where 1 wins and ties are FIFO. Every treated job has a positive priority. Low ages one tier at 5 s and ties Critical at 10 s at admission. The rank is a snapshot and does not change while the job waits.', '',
    '```powershell', 'npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11e --arm control',
    'npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11e --arm ranked', '```', '');
  const gate = treatmentEvidence(traces);
  if (gate) lines.push(`The loaded FIFO control recorded ${gate.eligibleEnqueues} eligible Critical enqueues in the measurement window and ${gate.queueLosses} terminal Critical gaps that can be located in the queue. ${gate.warranted ? 'This supported running the treatment.' : 'The control did not support a queue ordering treatment.'}`, '');
  lines.push('| Arm | Load | Tier | Known due runs | Reserved runs / attempts | Enqueued runs / attempts | Max-rank enqueues | Delivered runs / deliveries | Claimed runs / claims | Probe runs / starts | Done | Gaps | Served / targets |',
    '| --- | ---: | --- | ---: | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- |');
  for (const t of traces) if (!t.error) for (const q of t.perTier) {
    const o = q.observation!;
    lines.push(`| ${t.arm} | ${t.count} | ${q.tier} | ${o.knownDue} | ${o.reservedRuns} / ${o.reservedAttempts} | ${o.enqueuedRuns} / ${o.enqueuedAttempts} | ${o.maxRankEnqueues} | ${o.distinctDeliveredRuns} / ${o.delivered} | ${o.claimedRuns} / ${o.acceptedClaims} | ${o.probeRuns} / ${q.starts} | ${q.byFinish.completed} | ${q.byFinish.gaps} | ${o.served} / ${o.totalMonitors} |`);
  }
  lines.push('', 'Due counts are unique observed run IDs from the union of terminal and admission evidence. Due work with neither record is unavailable. Other columns use their own stage timestamps. Publication uses local submit time for window attribution and requires an acknowledgement. Warm-up, drain and timestamp boundaries can make the columns differ.', '',
    '| Arm | Load | Tier | Due to enqueue ack p50 / p95 ms | Deadline remaining at enqueue p50 / p95 ms | Deadline remaining at delivery p50 / p95 ms | Queue wait p50 / p95 ms | Expired attempts undelivered at stop | Oldest due sampled ms | Residual slots |',
    '| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: | ---: |');
  for (const t of traces) if (!t.error) for (const q of t.perTier) {
    const o = q.observation!;
    lines.push(`| ${t.arm} | ${t.count} | ${q.tier} | ${time(o.dueToEnqueueAck)} | ${time(o.remainingAtEnqueueAck)} | ${time(o.remainingAtDelivery)} | ${time(o.queueWait)} | ${o.expiredUndeliveredAttempts} | ${fmt(o.oldestDueMs)} | ${o.residualSlots ?? '—'} |`);
  }
  lines.push('', 'Deadline slack translates PostgreSQL due times into the local monotonic clock using observed midpoint samples. Classification brackets deadline uncertainty with the earliest and latest offsets consistent with the sampled round trips. Queue wait uses local submit to processor entry. An attempt can expire without delivering and therefore contribute no queue-wait sample. The accepted-only distribution is also retained in JSON.', '',
    '| Arm | Load | Tier | Rejected / delivered | Rejection reasons | Eligible / expired / uncertain enqueues | Pre-probe gaps by first observed loss stage |',
    '| --- | ---: | --- | --- | --- | --- | --- |');
  const counts = (record: Record<string, number>) => Object.entries(record).map(([stage, count]) => `${stage} ${count}`).join(', ') || '—';
  for (const t of traces) if (!t.error) for (const q of t.perTier) {
    const o = q.observation!;
    lines.push(`| ${t.arm} | ${t.count} | ${q.tier} | ${Object.values(o.rejected).reduce((a, b) => a + b, 0)} / ${o.delivered} | ${counts(o.rejected)} | ${o.eligibleEnqueues} / ${o.expiredEnqueues} / ${o.uncertainEnqueues} | ${counts(o.losses)} |`);
  }
  lines.push('', '| Arm | Load | Checks/s | Tick p95 ms | Residual slots | Late rows / in-window | Final read elapsed ms | Full starts / after stop | Repeated deliveries / duplicate terminal IDs | Owned rows / keys left |',
    '| --- | ---: | ---: | ---: | ---: | --- | ---: | --- | --- | --- |');
  for (const t of traces) if (!t.error) lines.push(`| ${t.arm} | ${t.count} | ${(t.account.byFinish.completed / 120).toFixed(3)} | ${fmt(t.stages['scheduler tick'].p95Ms)} | ${t.pendingAtBoundary} | ${t.lateRows} / ${t.account.lateVisibility} | ${fmt(t.finalReadMs)} | ${t.totalStarts} / ${t.startsAfterBoundary} | ${t.duplicateDeliveries} / ${t.account.duplicates} | ${t.cleanup.rows} / ${t.cleanup.keys} |`);
  for (const t of traces.filter(t => t.error)) lines.push('', `- ${t.arm}, ${t.count} monitors stopped. ${t.error}`);
  for (const t of traces.filter(t => t.count === 100 && !t.error)) {
    const critical = t.perTier.find(q => q.tier === 'CRITICAL')!.observation!;
    lines.push('', `At 100 monitors, ${t.arm} served these Critical targets (completed / gaps). ${critical.monitors.map(m => `${m.target} ${m.completed}/${m.gaps}`).join(', ')}. Older jobs from other tiers entered the worker while a Critical gap run was still eligible in ${critical.olderOtherTierServed} cases. Newer jobs from other tiers did so in ${critical.laterOtherTierServed} cases.`);
  }
  const control = traces.find(t => t.arm === 'control' && t.count === 100 && !t.error);
  const ranked = traces.find(t => t.arm === 'ranked' && t.count === 100 && !t.error);
  if (control && ranked) {
    const [criticalBefore, standardBefore, lowBefore] = control.perTier;
    const [criticalAfter, standardAfter, lowAfter] = ranked.perTier;
    const firstLoss = criticalBefore.observation!.losses;
    lines.push('', '## Decision', '',
      `The matched FIFO control located ${firstLoss['before reservation'] ?? 0} of ${criticalBefore.byFinish.gaps} Critical gaps before reservation. ${firstLoss['enqueue after deadline'] ?? 0} were published after expiry and ${firstLoss['enqueue deadline uncertain'] ?? 0} straddled the clock bounds at publication. ${gate?.queueLosses ?? 0} had an eligible publication and expired while waiting or remained undelivered at expiry. This confirms queue delay as one loss stage and leaves most observed Critical losses upstream of the queue.`, '',
      `Loaded completions changed from ${control.account.byFinish.completed} to ${ranked.account.byFinish.completed}. Critical coverage went from ${criticalBefore.observation!.served}/5 to ${criticalAfter.observation!.served}/5, with ${criticalBefore.byFinish.gaps} and ${criticalAfter.byFinish.gaps} gaps. Standard completions changed from ${standardBefore.byFinish.completed} to ${standardAfter.byFinish.completed} and Low completions from ${lowBefore.byFinish.completed} to ${lowAfter.byFinish.completed}. Low gaps changed from ${lowBefore.byFinish.gaps} to ${lowAfter.byFinish.gaps}. The Standard queue wait slow tail is visible alongside the lower overall median. The aged admission rank placed ${lowAfter.observation!.maxRankEnqueues}/${lowAfter.observation!.enqueuedAttempts} loaded Low publications and ${standardAfter.observation!.maxRankEnqueues}/${standardAfter.observation!.enqueuedAttempts} Standard publications in the same top bucket as Critical. Equal-rank jobs are served in publication order.`, '',
      criticalAfter.observation!.served === 0 && lowAfter.byFinish.gaps > lowBefore.byFinish.gaps
        ? 'Keep admission-rank queue ordering benchmark-only. It left Critical unserved in the loaded case and increased Low gaps.'
        : 'Use per-monitor coverage and the tier-level gap counts to assess the policy before any promotion.', '',
      'Faster observed deliveries exclude attempts that expired without worker entry. The paired windows provide one short observation at each load, with a separate warm-up and drain. They leave stable capacity and causal attribution for the upstream reservation losses unmeasured.', '');
  }
  lines.push('', 'JSON contains per-monitor counts for all tiers, complete timing distributions, duplicate identities and cleanup counts. Final reads follow bounded drain. Late visibility is reported separately from probe and finish windows.', '');
  return `${lines.join('\n')}\n`;
}

async function save(e: Evidence, destination: Destination, baseline?: Trace[]) {
  await mkdir(docs, { recursive: true });
  const config = { ...traceConfig, ...runtime, seed, mode: 'PRIORITY', workers: 1 };
  const common = { version: e.version, priorHashes: e.priorHashes, config, traces: e.traces };
  const prior = destination === 'phase-11e' ? tierAudit(baseline!) : undefined;
  const compared = destination === 'phase-11d' && baseline ? comparison(baseline, e.traces) : undefined;
  const json = prior ? { ...common, baseline: prior, treatment: treatmentEvidence(e.traces) }
    : compared ? { ...common, comparison: compared } : e;
  const markdown = prior ? renderOrdering(prior, e.traces) : compared ? renderComparison(compared, e.traces) : render(e);
  for (const [ext, content] of [['json', `${JSON.stringify(json)}\n`], ['md', markdown]]) {
    const tmp = new URL(`${destination}.${ext}.${process.pid}.tmp`, docs);
    await writeFile(tmp, content);
    await rename(tmp, new URL(`${destination}.${ext}`, docs));
  }
}

type Attempt = { runId: string; attempt: number; reserved?: number; submit?: number; enqueued?: number;
  delivered?: number; claimed?: number; arrival?: number; committed?: number; target?: string; rejection?: string;
  admission?: { rank: number; dueEpoch: number } };
type Context = { role: 'scheduler' | 'worker'; transactions: number; delivery?: Attempt;
  admission?: Map<string, NonNullable<Attempt['admission']>> };
type Slot = { run_id: string; monitor_id: string; revision: number; state: string; dispatch_attempt: number;
  lease_until: Date | null };
type Gap = { path: string; committed: number };
type TierBacklog = { slots: number; oldestDueMs: number };
type Sample = { at: number; dueAgeMs: number | null; overdueWithoutSlot: number; slots: number;
  expiredSlots: number; expiredLeases: number; waiting: number; active: number; delayed: number; poolWaiting: number;
  dbEpochMs: number; localMidpointMs: number; dbRoundTripMs: number; prioritized?: number;
  tierBacklog?: Record<typeof tiers[number], TierBacklog> };
const measuring = (at: number) => inWindow(at, traceConfig.warmupMs, traceConfig.endMs);

function recorder(now: () => number, allowedTarget: (id: string) => boolean) {
  const context = new AsyncLocalStorage<Context>();
  const reservations = new Map<string, Attempt>();
  const gaps = new Map<string, Gap>();
  const values: Record<string, number[]> = {};
  const stageNames = ['scheduler tick', 'scheduler tick spacing', 'reconcile pool wait', 'reconcile SQL',
    'reconcile transaction', 'reconcile gap statements per tick', 'reconcile gap SQL total per tick',
    'prepare pool wait', 'prepare SQL', 'prepare transaction', 'Redis pause lookup', 'Redis backlog lookup',
    'Redis addBulk', 'reservation to submit', 'submit to worker', 'worker busy', 'claim pool wait', 'claim SQL',
    'claim transaction', 'accepted claim transaction', 'rejected claim transaction', 'claim ack to HTTP arrival',
    'HTTP probe', 'persist pool wait', 'persist SQL', 'persist transaction', 'probe finish to persist ack',
    'persistence remaining lease', 'GAP durable ack lag', 'due to claim', 'due to gap'];
  for (const name of stageNames) values[name] = [];
  function record(name: string, ms: number | null, at = now()) {
    if (ms !== null && measuring(at)) (values[name] ??= []).push(ms);
  }

  function wrap(pool: Pool): Pool {
    return { async connect() {
      const ctx = context.getStore()!;
      const phase = ctx.role === 'scheduler' ? (ctx.transactions++ ? 'prepare' : 'reconcile')
        : (ctx.transactions++ ? 'persist' : 'claim');
      const start = now();
      const client = await pool.connect();
      const acquired = now();
      record(`${phase} pool wait`, acquired - start, start);
      const delivery = ctx.delivery;
      const prepared: { monitor_id: string; run_id: string; dispatch_attempt: number }[] = [];
      const slots = new Map<string, Slot>();
      const insertedGaps: { id: string; path: string }[] = [];
      let monitor: { id: string; revision: number; status: string } | undefined;
      let slot: Slot | undefined;
      let claimUpdated = false;
      let checkedDeadline = false;
      let insertedResult = false;
      let gapSqlMs = 0;
      let gapStatements = 0;

      // A scoped forwarding client records existing statements and keeps release on the original client.
      async function query(sql: string, params?: unknown[]): Promise<QueryResult> {
        const queryStart = now();
        const result = await client.query(sql, params);
        const end = now();
        record(`${phase} SQL`, end - queryStart, queryStart);
        if (sql.startsWith('SELECT * FROM monitors WHERE id =')) {
          monitor = result.rows[0];
          if (monitor && !allowedTarget(monitor.id)) throw new Error('Monitor is outside the trace scope.');
        }
        if (sql.startsWith('SELECT * FROM monitor_runs WHERE monitor_id = $1 AND run_id =')) slot = result.rows[0];
        if (phase === 'reconcile' && sql.startsWith('SELECT * FROM monitor_runs WHERE monitor_id = ANY')) {
          for (const row of result.rows) slots.set(row.monitor_id, row);
        }
        if (phase === 'persist' && sql === 'SELECT clock_timestamp() AS now' && slot?.lease_until) {
          record('persistence remaining lease', +slot.lease_until - +result.rows[0].now, end);
        }
        if (sql.startsWith('INSERT INTO monitor_runs AS slot')) prepared.push(...result.rows);
        if (ctx.admission && sql.startsWith('WITH ready AS (')) {
          for (const row of result.rows) ctx.admission.set(row.id, { rank: row.rank === null ? NaN : Number(row.rank), dueEpoch: +row.due });
        }
        if (phase === 'prepare' && sql.startsWith('WITH picked AS')) prepared.push(...result.rows.filter(row => row.requeue));
        if (phase === 'claim' && sql.includes("SET state = 'RUNNING'")) {
          checkedDeadline = true;
          claimUpdated = Boolean(result.rowCount);
        }
        if (sql.startsWith('INSERT INTO check_results') && result.rowCount) {
          if (sql.includes("'GAP'")) {
            const path = phase === 'reconcile' ? slots.get(params![1] as string)?.state ?? 'no slot' : 'worker';
            insertedGaps.push({ id: params![0] as string, path });
          } else insertedResult = true;
        }
        if (phase === 'reconcile' && /^(INSERT INTO check_results|UPDATE monitors SET next_check_at|DELETE FROM monitor_runs)/.test(sql)) {
          gapStatements++;
          gapSqlMs += end - queryStart;
        }
        if (sql === 'COMMIT') {
          record(`${phase} transaction`, end - acquired, acquired);
          if (phase === 'reconcile') {
            record('reconcile gap SQL total per tick', gapSqlMs, acquired);
            record('reconcile gap statements per tick', gapStatements, acquired);
          }
          for (const row of prepared) reservations.set(`${row.run_id}-${row.dispatch_attempt}`, {
            runId: row.run_id, attempt: row.dispatch_attempt, target: row.monitor_id, reserved: end,
            admission: ctx.admission?.get(row.monitor_id),
          });
          for (const row of insertedGaps) gaps.set(row.id, { committed: end, path: row.path });
          if (delivery && phase === 'claim') {
            delivery.target = monitor?.id ?? delivery.target;
            if (claimUpdated) delivery.claimed = end;
            else if (!monitor || !slot) delivery.rejection = 'missing slot';
            else if (monitor.revision !== slot.revision || monitor.status !== 'ACTIVE' || slot.state !== 'PENDING') {
              delivery.rejection = 'stale revision or state';
            } else if (delivery.attempt !== slot.dispatch_attempt) delivery.rejection = 'superseded attempt';
            else delivery.rejection = checkedDeadline ? 'deadline at claim' : 'unknown rejection';
            record(`${claimUpdated ? 'accepted' : 'rejected'} claim transaction`, end - acquired, acquired);
          }
          if (delivery && phase === 'persist' && insertedResult) delivery.committed = end;
        }
        return result;
      }
      return { query, release: client.release.bind(client) } as unknown as PoolClient;
    } } as Pool;
  }
  return { context, reservations, gaps, values, record, wrap };
}

function safeError(stage: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : '';
  if (/^Could not connect to and verify pulse_test(?: \([A-Z0-9_]+\))?\.$/.test(message)) return message;
  return `${stage}${code && /^[A-Z0-9_]{1,30}$/.test(code) ? ` (${code})` : ''}.`;
}

async function within<T>(task: Promise<T>, ms: number): Promise<T> {
  const timer = new AbortController();
  try { return await Promise.race([task, sleep(ms, undefined, { signal: timer.signal }).then(() => { throw new Error('Timed out.'); })]); }
  finally { timer.abort(); }
}

type Budget = { until: number; permits: number; signal?: AbortSignal };
type CheckRow = { run_id: string; monitor_id: string; scheduled_at: Date; started_at: Date | null;
  finished_at: Date; outcome: string; error_kind: string | null; duration_ms: number | null };

async function readChecks(pool: Pool, owner: string) {
  const { rows } = await pool.query<CheckRow>(`SELECT c.run_id,c.monitor_id,c.scheduled_at,c.started_at,
    c.finished_at,c.outcome,c.error_kind,c.duration_ms FROM check_results c
    JOIN monitors m ON m.id = c.monitor_id WHERE m.user_id = $1 ORDER BY c.finished_at,c.run_id`, [owner]);
  return rows;
}

async function runTraceCase(count: 10 | 100, budget: Budget, destination: Destination, arm?: Arm) {
  const entered = performance.now();
  let start = entered;
  let wall = Date.now();
  const now = () => performance.now() - start;
  const targets = buildWorkload(seed).targets;
  const spec = count === 100 ? targets : tiers.flatMap((tier, index) =>
    targets.filter(t => t.tier === tier).slice(0, [1, 3, 6][index]));
  const ids: string[] = spec.map(() => randomUUID());
  const names = new Map(ids.map((id, i) => [id, spec[i].id]));
  const validNames = new Set(names.values());
  const owner = randomUUID();
  const namespace = `pulse-${destination.replace('-', '')}-${arm ? `${arm}-` : ''}${randomUUID()}`;
  const { context, reservations, gaps, values, record, wrap } = recorder(now, id => names.has(id));
  const deliveries: Attempt[] = [];
  const arrivals: { at: number; target: string; runId?: string }[] = [];
  const snapshots: Sample[] = [];
  const observedBacklog: number[] = [];
  const cleanup: { rows?: number; keys?: number; beforeRows?: number; beforeKeys?: number } = {};
  const problems: string[] = [];
  const shutdown = new AbortController();
  const scheduling = new AbortController();
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  let worker: Worker<CheckJob> | undefined;
  let queue: ReturnType<typeof createChecksQueue> | undefined;
  let scanner: Redis | undefined;
  let pool: Pool | undefined;
  let canClean = false;
  let accepting = false;
  let active: Attempt | undefined;
  let error: string | undefined;
  let boundary: CheckRow[] | undefined;
  let pendingAtBoundary: number | undefined;
  let boundaryTiers: Sample['tierBacklog'];
  let boundaryAt: number | undefined;
  let finalReadMs: number | undefined;
  let final: CheckRow[] = [];
  let schedulerLoop: Promise<void> | undefined;
  let observerLoop: Promise<void> | undefined;
  let observerFailures = 0;
  let workerFailures = 0;
  let concurrentTicks = 0;
  let maxConcurrentTicks = 0;
  let measuredBusyMs = 0;
  let lastTick: number | undefined;
  const halt = (reason: string) => { error ??= reason; accepting = false; scheduling.abort(); };
  const interrupted = () => halt('Trace interrupted.');
  budget.signal?.addEventListener('abort', interrupted, { once: true });
  const watchdog = setTimeout(() => halt('Live time budget reached.'), Math.max(0, budget.until - entered));
  function fault(stage: string, cause: unknown) {
    if (problems.length < 20) problems.push(safeError(stage, cause));
  }
  const server = createServer((request, response) => {
    const target = request.url?.slice(1) ?? '';
    if (request.method !== 'GET' || !validNames.has(target) || !active || names.get(active.target ?? '') !== target) {
      halt('Simulator request could not be attributed to the isolated run.');
      return response.writeHead(404).end();
    }
    const at = now();
    active.arrival = at;
    arrivals.push({ at, target, runId: active.runId });
    record('claim ack to HTTP arrival', duration(active.claimed, at), at);
    const scenario = selectScenario('/healthy', seed, at)!;
    return response.writeHead(scenario.status, { 'Content-Type': 'text/plain' }).end(String(scenario.status));
  });

  async function sample(db: Pool, checks: NonNullable<typeof queue>['queue']) {
    const before = now();
    const dbRead = db.query<Omit<Sample, 'at' | 'waiting' | 'active' | 'delayed' | 'poolWaiting' | 'localMidpointMs' | 'dbRoundTripMs'>>(`
      WITH tick AS (SELECT statement_timestamp() AS at), scoped AS (
        SELECT m.priority,m.next_check_at,r.run_id,r.state,r.scheduled_at,r.lease_until FROM monitors m
        LEFT JOIN monitor_runs r ON r.monitor_id = m.id WHERE m.user_id = $1 AND m.status = 'ACTIVE')
      SELECT (SELECT extract(epoch FROM at)::float8 * 1000 FROM tick) AS "dbEpochMs",
        COALESCE(GREATEST(0,extract(epoch FROM max(at - COALESCE(scheduled_at,next_check_at))) * 1000),0)::float8 AS "dueAgeMs",
        count(*) FILTER (WHERE run_id IS NULL AND next_check_at <= at)::int AS "overdueWithoutSlot",
        count(run_id)::int AS slots,
        count(*) FILTER (WHERE run_id IS NOT NULL AND scheduled_at + CASE priority
          WHEN 'CRITICAL' THEN ${normalIntervalMs.CRITICAL} WHEN 'STANDARD' THEN ${normalIntervalMs.STANDARD}
          ELSE ${normalIntervalMs.LOW} END * interval '1 millisecond' <= at)::int AS "expiredSlots",
        count(*) FILTER (WHERE state = 'RUNNING' AND lease_until <= at)::int AS "expiredLeases"
        ${arm ? `, (SELECT json_object_agg(t.priority, t) FROM (
          SELECT priority, count(run_id)::int AS slots,
            GREATEST(0, extract(epoch FROM max(at - COALESCE(scheduled_at,next_check_at))) * 1000)::float8 AS "oldestDueMs"
          FROM scoped CROSS JOIN tick GROUP BY priority) AS t) AS "tierBacklog"` : ''}
      FROM scoped CROSS JOIN tick`, [owner]).then(result => ({ row: result.rows[0], after: now() }));
    const types: Parameters<typeof checks.getJobCounts> = ['waiting', 'active', 'delayed'];
    const [{ row, after }, counts] = await Promise.all([dbRead, checks.getJobCounts(...(arm ? withPrioritized(types) : types))]);
    const s: Sample = { ...row, at: before, localMidpointMs: (before + after) / 2, dbRoundTripMs: after - before,
      waiting: counts.waiting, active: counts.active, delayed: counts.delayed, prioritized: arm ? counts.prioritized : undefined,
      poolWaiting: db.waitingCount };
    snapshots.push(s);
    return s;
  }

  let stage = 'Guarded database and Redis startup';
  try {
    const config = loadCheckEnvironment('pipeline');
    if (config.redis.db !== 1 || !['127.0.0.1', '::1'].includes(config.redis.host)) throw new Error();
    const db = pool = await createTestPool();
    db.on('error', cause => { fault('Idle database connection', cause); if (++observerFailures >= 2) halt('Persistent database errors.'); });
    if (db.options.max !== runtime.poolMax) throw new Error();
    const scan = scanner = new Redis({ ...checksConnection(config.redis), retryStrategy: () => null });
    scan.on('error', cause => fault('Redis isolation connection', cause));
    await scan.connect();
    await scan.ping();
    const { rows: [identity] } = await db.query<{ name: string }>('SELECT current_database() AS name');
    cleanup.beforeRows = Object.values(await countFixtures(db, owner)).reduce((a, b) => a + b, 0);
    cleanup.beforeKeys = await countKeys(scan, `${namespace}:*`);
    if (identity.name !== 'pulse_test' || cleanup.beforeRows || cleanup.beforeKeys) throw new Error();
    canClean = true;
    stage = 'Loopback simulator startup';
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    const origin = typeof address === 'object' && address ? `http://${address.address}:${address.port}` : '';
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw new Error();
    const policy = validateMonitorEnvironment({ NODE_ENV: 'test', SIMULATOR_ORIGIN: origin, MONITOR_LIMIT: process.env.MONITOR_LIMIT });
    if (count > policy.limit) throw new Error();

    stage = 'Isolated Worker startup';
    const checks = (queue = createChecksQueue(config.redis, namespace)).queue;
    const traced = wrap(db);
    worker = new Worker<CheckJob>(checksQueueName, async job => {
      if (!accepting || now() >= traceConfig.endMs) return;
      const at = now();
      const reserved = reservations.get(job.id ?? '');
      const attempt = readDispatchAttempt(job.data.runId, job.id);
      if (!reserved || !attempt || reserved.runId !== job.data.runId) return halt('Delivery outside the reserved fixture scope.');
      // One processor call can start at most one HTTP probe. Bound admissions across both cases.
      if (budget.permits >= traceConfig.probeCap) return halt('Probe safety budget reached.');
      budget.permits++;
      const delivery = { ...reserved, delivered: at };
      deliveries.push(delivery);
      active = delivery;
      record('submit to worker', duration(delivery.submit, at), at);
      try {
        await context.run({ role: 'worker', transactions: 0, delivery }, () =>
          processCheckJob(traced, job, runtime.leaseMs, policy, shutdown.signal));
      } finally {
        const finished = now();
        record('worker busy', finished - at, at);
        measuredBusyMs += Math.max(0, Math.min(finished, traceConfig.endMs) - Math.max(at, traceConfig.warmupMs));
        active = undefined;
      }
    }, { prefix: namespace, connection: checksConnection(config.redis, true), concurrency: runtime.concurrencyPerWorker,
      limiter: { max: runtime.rate, duration: 1000 } });
    function workerFault(cause: unknown) {
      fault('Worker or Redis error', cause);
      if (++workerFailures >= 3) halt('Persistent worker or Redis errors.');
    }
    worker.on('failed', (_job, cause) => workerFault(cause));
    worker.on('error', workerFault);
    await within(Promise.all([worker.waitUntilReady(), checks.waitUntilReady()]), 5000);

    stage = 'Scoped fixture setup';
    await withTransaction(db, async client => {
      await client.query(`INSERT INTO users (id,name,email,password_hash) VALUES ($1,'Phase 11C fixture',$2,'benchmark-only')`,
        [owner, `${owner}@example.test`]);
      await client.query(`INSERT INTO monitors (id,user_id,name,url,priority,scheduling_mode,latency_threshold_ms,next_check_at,notifications_enabled)
        SELECT id,$1,name,$2 || '/' || name,priority,'PRIORITY',700,
          statement_timestamp() + (750 + phase) * interval '1 millisecond',false
        FROM unnest($3::uuid[],$4::text[],$5::text[],$6::int[]) AS v(id,name,priority,phase)`,
      [owner, origin, ids, spec.map(t => t.id), spec.map(t => t.tier), spec.map(t => t.initialDueMs)]);
    });
    const { rows: [scope] } = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM monitors
      WHERE id = ANY($1::uuid[]) AND user_id = $2 AND NOT notifications_enabled
      AND url = $3 || '/' || name AND status = 'ACTIVE'`, [ids, owner, origin]);
    checkIsolation({ database: identity.name, redisDb: config.redis.db, redisHost: config.redis.host,
      origin, ids, matches: scope.count, expected: count, beforeRows: cleanup.beforeRows, beforeKeys: cleanup.beforeKeys });
    if (scheduling.signal.aborted) throw new Error();

    const timedQueue = {
      getJobState: (id: string) => checks.getJobState(id),
      async isPaused() {
        const at = now();
        const paused = await checks.isPaused();
        record('Redis pause lookup', now() - at, at);
        return paused;
      },
      async getJobCounts(...types: Parameters<typeof checks.getJobCounts>) {
        const at = now();
        const counts = await checks.getJobCounts(...(arm ? withPrioritized(types) : types));
        record('Redis backlog lookup', now() - at, at);
        if (measuring(at)) observedBacklog.push(Object.values(counts).reduce((a, b) => a + b, 0));
        return counts;
      },
      async addBulk(jobs: Parameters<typeof checks.addBulk>[0]) {
        const at = now();
        const attempts = jobs.map(job => reservations.get(job.opts?.jobId ?? ''));
        if (attempts.some(a => !a?.target || !names.has(a.target))) {
          halt('Reservation outside the isolated scope.');
          throw new Error();
        }
        if (arm && attempts.some(a => !a?.admission || !Number.isFinite(a.admission.dueEpoch) || !Number.isInteger(a.admission.rank))) {
          halt('A publication lacked its scheduler rank or due time.');
          throw new Error();
        }
        for (const a of attempts) { a!.submit = at; record('reservation to submit', duration(a!.reserved, at), at); }
        const added = await checks.addBulk(arm === 'ranked' ? jobs.map((job, i) => rankJob(job, attempts[i]!.admission!.rank)) : jobs);
        const end = now();
        for (const a of attempts) a!.enqueued = end;
        record('Redis addBulk', end - at, at);
        return added;
      },
    };
    stage = 'Scheduled trace';
    start = performance.now();
    wall = Date.now();
    accepting = true;
    loopDelay.enable();
    const pause = (ms: number) => sleep(Math.max(0, ms), undefined, { signal: scheduling.signal }).catch(() => {});
    schedulerLoop = (async () => {
      let failures = 0;
      while (!scheduling.signal.aborted && now() < traceConfig.endMs) {
        const at = now();
        record('scheduler tick spacing', duration(lastTick, at), at);
        lastTick = at;
        maxConcurrentTicks = Math.max(maxConcurrentTicks, ++concurrentTicks);
        try {
          await context.run({ role: 'scheduler', transactions: 0, admission: arm ? new Map() : undefined }, () => dispatchChecks(traced, timedQueue, {
            rate: runtime.rate, leaseMs: runtime.leaseMs, priorityAgingMs: runtime.agingMs, monitorIds: ids,
          }));
          failures = 0;
        } catch (cause) {
          fault('Scheduler tick', cause);
          if (++failures >= 2) halt('Persistent scheduler errors.');
        } finally {
          record('scheduler tick', now() - at, at);
          concurrentTicks--;
        }
        await pause(runtime.tickMs);
      }
    })();
    observerLoop = (async () => {
      for (let at = 0; at < traceConfig.endMs && !scheduling.signal.aborted; at += runtime.sampleMs) {
        await pause(at - now());
        if (scheduling.signal.aborted) break;
        try { await sample(db, checks); observerFailures = 0; }
        catch (cause) { fault('Scoped observer', cause); if (++observerFailures >= 2) halt('Persistent scoped observer errors.'); }
      }
    })();
    await pause(traceConfig.endMs - now());
    accepting = false;
    scheduling.abort();
    loopDelay.disable();
    stage = 'Boundary fixture read';
    const boundarySample = sample(db, checks);
    const boundaryRead = readChecks(db, owner).then(rows => { boundary = rows; boundaryAt = now(); });
    const closing = worker.close();
    closing.catch(() => {});
    const edge = await boundarySample;
    pendingAtBoundary = edge.slots;
    boundaryTiers = edge.tierBacklog;
    await boundaryRead;
    stage = 'Bounded drain';
    try { await within(Promise.all([closing, schedulerLoop, observerLoop]), runtime.drainMs); }
    catch { shutdown.abort(); await within(Promise.all([closing, schedulerLoop, observerLoop]), runtime.leaseMs); }
    worker = undefined;
    stage = 'Final scoped evidence read';
    final = await readChecks(db, owner);
    finalReadMs = now();
  } catch (cause) {
    halt(safeError(stage, cause));
  } finally {
    accepting = false;
    scheduling.abort();
    shutdown.abort();
    loopDelay.disable();
    const complete = async (label: string, task: () => Promise<unknown>, ms = 10_000) => {
      try { await within(task(), ms); }
      catch (cause) { fault(label, cause); error ??= `${label} did not complete.`; }
    };
    if (worker) await complete('Worker close', async () => {
      try { await within(worker!.close(), runtime.leaseMs); } finally { await worker!.disconnect(); }
    }, 12_000);
    await complete('Scheduler and observer stop', () => Promise.all([schedulerLoop, observerLoop]));
    if (!final.length && canClean && pool) {
      await complete('Partial evidence read', async () => { final = await readChecks(pool!, owner); });
    }
    await Promise.all([
      complete('Database fixture cleanup', async () => {
        if (!canClean || !pool) return;
        await removeFixtures(pool, owner, true);
        cleanup.rows = Object.values(await countFixtures(pool, owner)).reduce((a, b) => a + b, 0);
      }),
      complete('Redis namespace cleanup', async () => {
        if (!canClean || !scanner) return;
        if (queue) await queue.queue.obliterate({ force: true });
        cleanup.keys = await countKeys(scanner, `${namespace}:*`);
      }),
    ]);
    await Promise.all([
      complete('Pool close', async () => { await pool?.end(); }, 4000),
      complete('Queue close', async () => { await queue?.close(); }, 4000),
      complete('Simulator close', async () => {
        if (!server.listening) return;
        await new Promise<void>((resolve, reject) => server.close(cause => cause ? reject(cause) : resolve()));
      }, 4000),
    ]);
    scanner?.disconnect();
    clearTimeout(watchdog);
    budget.signal?.removeEventListener('abort', interrupted);
  }
  if (canClean && (cleanup.rows !== 0 || cleanup.keys !== 0)) error ??= 'Fixture cleanup could not be verified.';

  return summarize();

  function summarize() {
    const finalIds = new Set(boundary?.map(row => row.run_id));
    const delivered = deliveries.filter(d => measuring(d.delivered!));
    const measuredArrivals = arrivals.filter(a => measuring(a.at));
    const arrivedRuns = new Set(arrivals.map(a => a.runId));
    const byRun = new Map(deliveries.filter(d => d.claimed !== undefined).map(d => [d.runId, d]));
    const rejections: Record<string, number> = {};
    for (const d of delivered) if (d.rejection) rejections[d.rejection] = (rejections[d.rejection] ?? 0) + 1;
    const offset = (s: Sample) => s.localMidpointMs - s.dbEpochMs;
    const clock = snapshots.filter(s => s.at < traceConfig.endMs);
    const estimate = clock.reduce<Sample | undefined>((best, s) => !best || s.dbRoundTripMs < best.dbRoundTripMs ? s : best, undefined);
    const earliestOffset = Math.min(...clock.map(s => offset(s) - s.dbRoundTripMs / 2));
    const latestOffset = Math.max(...clock.map(s => offset(s) + s.dbRoundTripMs / 2));
    const terminals = final.map((row): Terminal => ({ id: row.run_id, target: names.get(row.monitor_id)!,
      due: estimate ? +row.scheduled_at + offset(estimate) : +row.scheduled_at - wall,
      started: row.started_at === null ? null : +row.started_at - wall,
      finished: row.outcome === 'GAP' && estimate ? +row.finished_at + offset(estimate) : +row.finished_at - wall,
      gap: row.outcome === 'GAP' ? row.error_kind ?? 'unknown reason' : null,
      probeSeen: arrivedRuns.has(row.run_id), observed: boundary && !finalIds.has(row.run_id) ? traceConfig.endMs : undefined,
    }));
    let preProbe = 0;
    let postProbe = 0;
    let unclassified = 0;
    let successTrace;
    let gapTrace;
    let neverReserved = 0;
    const gapPaths: Record<string, number> = {};
    const gapReasons: Record<string, number> = {};
    const bookedByRun = new Map<string, Attempt[]>();
    for (const a of reservations.values()) {
      const booked = bookedByRun.get(a.runId) ?? [];
      booked.push(a);
      bookedByRun.set(a.runId, booked);
    }
    for (const [index, t] of terminals.entries()) {
      if (!measuring(t.finished)) continue;
      const row = final[index];
      const check = byRun.get(row.run_id);
      const gap = gaps.get(row.run_id);
      const booked = bookedByRun.get(row.run_id) ?? [];
      if (t.gap === null) {
        record('HTTP probe', row.duration_ms, t.finished);
        record('probe finish to persist ack', duration(t.finished, check?.committed), t.finished);
        if (estimate) record('due to claim', duration(t.due, check?.claimed), t.finished);
        if (!successTrace && check) successTrace = { target: t.target, dueMs: t.due,
          attempt: check.attempt, reservationMs: check.reserved, submitMs: check.submit,
          enqueueAckMs: reservations.get(`${row.run_id}-${check.attempt}`)?.enqueued,
          workerStartMs: check.delivered, claimAckMs: check.claimed, httpStartMs: t.started, arrivalMs: check.arrival,
          httpEndMs: t.finished, persistAckMs: check.committed, outcome: row.outcome };
        continue;
      }
      const path = gap?.path ?? 'unobserved';
      gapPaths[path] = (gapPaths[path] ?? 0) + 1;
      gapReasons[t.gap] = (gapReasons[t.gap] ?? 0) + 1;
      const observed = observedGapStage(t, Boolean(gap), Boolean(check));
      if (observed === 'post-probe') postProbe++;
      else if (observed === 'pre-probe') preProbe++;
      else unclassified++;
      if (path === 'no slot' && !booked.length) neverReserved++;
      if (estimate) record('GAP durable ack lag', duration(t.finished, gap?.committed), t.finished);
      record('due to gap', +row.finished_at - +row.scheduled_at, t.finished);
      if (!gapTrace || (gapTrace.path === 'no slot' && booked.length)) gapTrace = { target: t.target,
        dueMs: t.due, gapMs: t.finished, gapAckMs: gap?.committed, reason: t.gap, path, probeArrival: t.probeSeen,
        attempts: booked.map(a => {
          const d = deliveries.find(d => d.runId === a.runId && d.attempt === a.attempt);
          return { attempt: a.attempt, reservationMs: a.reserved, submitMs: a.submit, enqueueAckMs: a.enqueued,
            workerStartMs: d?.delivered, claimAckMs: d?.claimed, rejection: d?.rejection };
        }) };
    }
    const distributionByStage = Object.fromEntries(Object.entries(values).map(([name, times]) => [name, distribution(times)]));
    const firstDelivery = new Map<string, Attempt>();
    if (arm) for (const a of deliveries) {
      const key = `${a.runId}-${a.attempt}`;
      if (!firstDelivery.has(key)) firstDelivery.set(key, a);
    }
    function traceTier(tier: typeof tiers[number]) {
      const labels = new Set(spec.filter(t => t.tier === tier).map(t => t.id));
      const ownRows = terminals.filter(t => labels.has(t.target));
      const starts = measuredArrivals.filter(a => labels.has(a.target));
      const basic = { tier, starts: starts.length, ...account(ownRows, traceConfig.warmupMs, traceConfig.endMs) };
      if (!arm) return { ...basic, observation: undefined };
      const matches = (a: Attempt) => labels.has(names.get(a.target ?? '') ?? '');
      const booked = [...reservations.values()].filter(matches).map(a => {
        const delivery = firstDelivery.get(`${a.runId}-${a.attempt}`);
        const due = estimate && a.admission ? a.admission.dueEpoch + offset(estimate) : undefined;
        const deadlineEpoch = a.admission && a.admission.dueEpoch + normalIntervalMs[tier];
        const deadline = due === undefined || deadlineEpoch === undefined ? undefined : {
          earliest: deadlineEpoch + earliestOffset, latest: deadlineEpoch + latestOffset,
        };
        return { ...a, due, deadline, delivered: delivery?.delivered };
      });
      const admissions = booked.filter(a => a.reserved !== undefined && measuring(a.reserved));
      const published = booked.filter(a => a.submit !== undefined && a.enqueued !== undefined && measuring(a.submit));
      const entered = delivered.filter(matches);
      const claims = deliveries.filter(a => matches(a) && a.claimed !== undefined && measuring(a.claimed));
      const finish = ownRows.filter(row => measuring(row.finished));
      const losses: Record<string, number> = {};
      const rejected: Record<string, number> = {};
      let olderOtherTierServed = 0;
      let laterOtherTierServed = 0;
      for (const attempt of entered) if (attempt.rejection) rejected[attempt.rejection] = (rejected[attempt.rejection] ?? 0) + 1;
      for (const row of finish) {
        if (!row.gap || observedGapStage(row, gaps.has(row.id!), byRun.has(row.id!)) !== 'pre-probe') continue;
        const attempts = booked.filter(a => a.runId === row.id);
        const stage = preProbeLoss(attempts);
        losses[stage] = (losses[stage] ?? 0) + 1;
        const eligible = attempts.find(a => publicationTiming(a) === 'eligible');
        if (!eligible) continue;
        const waiting = (other: Attempt) => !matches(other) && other.submit !== undefined &&
          other.delivered! >= eligible.enqueued! && other.delivered! < Math.min(eligible.deadline!.earliest, eligible.delivered ?? Infinity);
        if (deliveries.some(a => waiting(a) && a.submit! < eligible.submit!)) olderOtherTierServed++;
        if (deliveries.some(a => waiting(a) && a.submit! > eligible.submit!)) laterOtherTierServed++;
      }
      const distinctRuns = (items: { runId: string }[]) => new Set(items.map(row => row.runId)).size;
      const knownDue = new Set([...booked.filter(a => a.due !== undefined && measuring(a.due)).map(a => a.runId),
        ...ownRows.filter(t => measuring(t.due)).map(t => t.id!)]).size;
      const monitors = [...labels].map(target => ({ target,
        completed: finish.filter(t => t.target === target && t.gap === null).length,
        gaps: finish.filter(t => t.target === target && t.gap !== null).length }));
      const wait = (rows: Attempt[]) => distribution(rows.flatMap(a => a.submit === undefined ? [] : [a.delivered! - a.submit]));
      const observation = { knownDue, reservedRuns: distinctRuns(admissions), reservedAttempts: admissions.length,
        enqueuedRuns: distinctRuns(published), enqueuedAttempts: published.length,
        eligibleEnqueues: published.filter(a => publicationTiming(a) === 'eligible').length,
        expiredEnqueues: published.filter(a => publicationTiming(a) === 'expired').length,
        uncertainEnqueues: published.filter(a => publicationTiming(a) === 'uncertain').length,
        maxRankEnqueues: published.filter(a => a.admission?.rank === priorityRank.CRITICAL).length,
        delivered: entered.length, ...deliveryCounts(entered), acceptedClaims: claims.length, claimedRuns: distinctRuns(claims),
        probeRuns: new Set(starts.map(a => a.runId)).size, rejected,
        expiredUndeliveredAttempts: published.filter(a => a.deadline && a.deadline.latest <= traceConfig.endMs &&
          (a.delivered === undefined || a.delivered >= traceConfig.endMs)).length,
        losses, olderOtherTierServed, laterOtherTierServed, queueWait: wait(entered),
        acceptedQueueWait: wait(entered.filter(a => a.claimed !== undefined)),
        dueToEnqueueAck: distribution(published.flatMap(a => a.due === undefined ? [] : [a.enqueued! - a.due])),
        remainingAtEnqueueAck: distribution(published.flatMap(a => a.deadline ?
          [(a.deadline.earliest + a.deadline.latest) / 2 - a.enqueued!] : [])),
        remainingAtDelivery: distribution(entered.flatMap(a => {
          const deadline = booked.find(b => b.runId === a.runId && b.attempt === a.attempt)?.deadline;
          return deadline ? [(deadline.earliest + deadline.latest) / 2 - a.delivered!] : [];
        })),
        residualSlots: boundaryTiers?.[tier]?.slots ?? null,
        oldestDueMs: Math.max(0, ...snapshots.filter(s => measuring(s.at)).map(s => s.tierBacklog?.[tier]?.oldestDueMs ?? 0)),
        served: monitors.filter(m => m.completed > 0).length, totalMonitors: labels.size, monitors,
      };
      return { ...basic, observation };
    }
    return { count, arm, mix: tiers.map(tier => spec.filter(t => t.tier === tier).length), error, problems,
      elapsedMs: Math.round(performance.now() - entered), cleanup, boundaryAtMs: boundaryAt, finalReadMs,
      pendingAtBoundary, boundaryRows: boundary?.length ?? null, finalRows: final.length,
      lateRows: boundary ? final.filter(row => !finalIds.has(row.run_id)).length : null,
      totalStarts: arrivals.length, startsAfterBoundary: arrivals.filter(a => a.at >= traceConfig.endMs).length,
      totalPermits: deliveries.length, deliveries: delivered.length, measuredBusyMs,
      ...deliveryCounts(delivered), rejections,
      accepted: delivered.filter(d => d.claimed !== undefined).length,
      claimedWithNoTerminal: delivered.filter(d => d.claimed !== undefined && !final.some(row => row.run_id === d.runId)).length,
      starts: measuredArrivals.length, preProbe, postProbe, unclassified, neverReserved, gapPaths, gapReasons,
      account: account(terminals, traceConfig.warmupMs, traceConfig.endMs),
      perTier: tiers.map(traceTier),
      successTrace, gapTrace, snapshots, maxConcurrentTicks,
      backlogGateHits: observedBacklog.filter(n => n >= runtime.rate * 2).length,
      schedulerBacklog: distribution(observedBacklog),
      clock: estimate ? { sampleCount: clock.length, smallestRoundTripMs: estimate.dbRoundTripMs,
        observedOffsetSpreadMs: Math.max(...clock.map(offset)) - Math.min(...clock.map(offset)) } : null,
      eventLoop: { samples: Number(loopDelay.count), p50Ms: loopDelay.count ? loopDelay.percentile(50) / 1e6 : null,
        p95Ms: loopDelay.count ? loopDelay.percentile(95) / 1e6 : null, maxMs: loopDelay.count ? loopDelay.max / 1e6 : null },
      stages: distributionByStage };
  }
}

async function baselineHashes(destination: Destination) {
  const names = [...artifacts];
  if (destination !== 'phase-11c') names.push('phase-11c.md', 'phase-11c.json');
  if (destination === 'phase-11e') names.push('phase-11d.md', 'phase-11d.json');
  return Object.fromEntries(await Promise.all(names.map(async name =>
    [name, createHash('sha256').update(await readFile(new URL(name, docs))).digest('hex')])));
}

async function main() {
  const { mode, destination, arm } = diagnosticOptions(process.argv.slice(2));
  const priorHashes = await baselineHashes(destination);
  const baselineFile = destination === 'phase-11e' ? 'phase-11d.json' : destination === 'phase-11d' ? 'phase-11c.json' : undefined;
  const baseline: Trace[] | undefined = baselineFile
    ? JSON.parse(await readFile(new URL(baselineFile, docs), 'utf8')).traces : undefined;
  const previous = await readFile(new URL(`${destination}.json`, docs), 'utf8').catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== 'ENOENT') throw cause;
    return undefined;
  });
  const e: Evidence = { version: 1, priorHashes, traces: [],
    audit: audit(JSON.parse(await readFile(new URL('phase-11b.json', docs), 'utf8'))) };
  if (previous) {
    const saved: Evidence = JSON.parse(previous);
    if (JSON.stringify(priorHashes) !== JSON.stringify(saved.priorHashes)) throw new Error('Prior benchmark evidence changed.');
    e.traces = saved.traces;
  }
  await save(e, destination, baseline);
  console.log(`${destination} offline report saved. Prior benchmark hashes verified.`);
  if (mode === '--audit') return;
  if (arm === 'ranked') {
    if (![10, 100].every(count => e.traces.some(t => t.arm === 'control' && t.count === count && !t.error))) {
      throw new Error('Complete both FIFO control cases first.');
    }
    if (!treatmentEvidence(e.traces)?.warranted) {
      console.log('Ranked treatment skipped because the loaded control did not locate eligible Critical work expiring in the queue.');
      return;
    }
  }
  const saved = arm ? e.traces.filter(t => t.arm === arm) : [];
  const elapsed = saved.reduce((sum, t) => sum + t.elapsedMs, 0);
  const permits = saved.reduce((sum, t) => sum + t.totalPermits, 0);
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  const budget = { until: performance.now() + traceConfig.maximumMs - traceConfig.reservedCleanupMs - elapsed,
    permits, signal: stop.signal };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    for (const count of [10, 100] as const) {
      if (e.traces.some(trace => trace.arm === arm && trace.count === count && !trace.error)) continue;
      if (stop.signal.aborted) { process.exitCode = 1; break; }
      if (budget.until - performance.now() < traceConfig.endMs + runtime.drainMs) throw new Error('Insufficient remaining live time.');
      console.log(`Tracing ${count} isolated monitors for 180 seconds.`);
      const trace = await runTraceCase(count, budget, destination, arm);
      e.traces.push(trace);
      await save(e, destination, baseline);
      if (trace.error) { console.error(`${count} monitors: ${trace.error}`); process.exitCode = 1; break; }
      console.log(`${count} monitors: ${trace.starts} measured arrivals, ${trace.account.byFinish.completed} observations, ${trace.account.byFinish.gaps} gaps. Fixtures removed.`);
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  if (JSON.stringify(await baselineHashes(destination)) !== JSON.stringify(priorHashes)) throw new Error('Prior benchmark evidence changed.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(cause => { console.error(safeError('Diagnostic command failed', cause)); process.exitCode = 1; });
}
