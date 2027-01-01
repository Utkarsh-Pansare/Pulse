# Phase 11C · Scheduling diagnostics

## Reproduce

```powershell
npm.cmd run bench:test --workspace backend
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd run bench:diagnose --workspace backend -- --audit
wsl -d Ubuntu -- redis-cli ping
npm.cmd run bench:diagnose --workspace backend -- --trace
git diff --check
```

## Phase 11B audit

Seed 42. One scheduler, one process, 1/2/4 real BullMQ Worker instances, concurrency 1 per worker, pool max 3. The scheduler waits 500 ms after a tick finishes. The batch limit is 50 and the queue gate at rate 20 is 40 waiting, active or delayed jobs. Worker leases are 10 s. A scheduled slot instead expires in 5/30/60 s by tier. A pending reservation is eligible for another dispatch attempt after 3.333 s. Both 11B measurement windows for Priority-1 are listed separately. Its first window is [60 s, 240 s); its second is [720 s, 840 s). Phase 11B intentionally retained a pre-fixture DNS failure and a later successful detection run.

| Case / window | Tier | Simulator starts | Non-GAP by finish | GAP by finish | Known due cohort done / GAP | Due carry-in done / GAP | Due carry-out done / GAP |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| priority-1 / scaling | ALL | 8 | 8 | 300 | 5 / 258 | 3 / 59 | 0 / 17 |
| priority-1 / scaling | CRITICAL | 0 | 0 | 92 | 0 / 90 | 0 / 5 | 0 / 3 |
| priority-1 / scaling | STANDARD | 0 | 0 | 107 | 0 / 105 | 0 / 5 | 0 / 3 |
| priority-1 / scaling | LOW | 8 | 8 | 101 | 5 / 63 | 3 / 49 | 0 / 11 |
| priority-1 / savings | ALL | 13 | 13 | 191 | 13 / 160 | 0 / 31 | 0 / 0 |
| priority-1 / savings | CRITICAL | 0 | 0 | 64 | 0 / 59 | 0 / 5 | 0 / 0 |
| priority-1 / savings | STANDARD | 3 | 3 | 77 | 3 / 64 | 0 / 13 | 0 / 0 |
| priority-1 / savings | LOW | 10 | 10 | 50 | 10 / 37 | 0 / 13 | 0 / 0 |
| priority-2 / scaling | ALL | 86 | 86 | 210 | 64 / 185 | 28 / 32 | 6 / 7 |
| priority-2 / scaling | CRITICAL | 0 | 0 | 89 | 0 / 87 | 0 / 3 | 0 / 1 |
| priority-2 / scaling | STANDARD | 29 | 29 | 79 | 22 / 71 | 7 / 10 | 0 / 2 |
| priority-2 / scaling | LOW | 57 | 57 | 42 | 42 / 27 | 21 / 19 | 6 / 4 |
| priority-4 / scaling | ALL | 198 | 198 | 126 | 173 / 117 | 29 / 9 | 4 / 0 |
| priority-4 / scaling | CRITICAL | 0 | 0 | 91 | 0 / 87 | 0 / 4 | 0 / 0 |
| priority-4 / scaling | STANDARD | 79 | 79 | 35 | 72 / 30 | 8 / 5 | 1 / 0 |
| priority-4 / scaling | LOW | 119 | 119 | 0 | 101 / 0 | 21 / 0 | 3 / 0 |
| adaptive-1 / savings | ALL | 5 | 5 | 184 | 5 / 150 | 0 / 34 | 0 / 0 |
| adaptive-1 / savings | CRITICAL | 0 | 0 | 60 | 0 / 55 | 0 / 5 | 0 / 0 |
| adaptive-1 / savings | STANDARD | 4 | 4 | 64 | 4 / 49 | 0 / 15 | 0 / 0 |
| adaptive-1 / savings | LOW | 1 | 1 | 60 | 1 / 46 | 0 / 14 | 0 / 0 |

The independent finish-window calculation reproduces the published 8/86/198 completions and 300/210/126 gaps. All 636 scaling gaps are MISSED with null stored start. Each scaling run has zero persisted Critical observations. The legacy samples lack run IDs and cannot prove every gap had no HTTP request, because redispatch can reset a prior running slot. The due-cohort columns use retained rows and Phase 11B’s midpoint clock correction. They answer a separate question from event throughput. The 570 ideal checks (180/210/180) describe nominal demand only.

| Case | Mode | Workers | Critical / Standard / Low | Processor permits | Simulator starts | Retained terminal rows |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| priority-1 (complete) | PRIORITY | 1 | 5 / 35 / 60 | 2335 | 65 | 1326 |
| priority-2 (complete) | PRIORITY | 2 | 5 / 35 / 60 | 1074 | 149 | 396 |
| priority-4 (complete) | PRIORITY | 4 | 5 / 35 / 60 | 924 | 308 | 448 |
| detection (failed) | ADAPTIVE | 1 | 5 / 0 / 0 | 0 | 0 | 0 |
| detection (complete) | ADAPTIVE | 1 | 5 / 0 / 0 | 165 | 165 | 165 |
| adaptive-1 (complete) | ADAPTIVE | 1 | 5 / 35 / 60 | 2404 | 48 | 1314 |

The above counts span each full case. Recorded configurations match the declared cases. The Priority scaling windows contain no observed probe carry-in or carry-out among retained results. Their boundary snapshots contain 18, 23 and 29 durable slots respectively.

Simulator arrivals, non-GAP finished rows, GAP finished rows, and durable pending slots are different units. A BullMQ delivery can consume an admission permit and exit before HTTP. Phase 11B stored final job age by run ID, so its delay distribution selects persisted observations and cannot describe discarded deliveries. It sampled overdue monitors without a slot separately from slot rows. Warm-up and drain can cross interval boundaries. Snapshot times lag nominal boundaries. The two-worker final read had 396 rows; subsequent cleanup saw 398. Their outcomes and timestamps were not retained, so they were not added to any window.

## Source path and open questions

- `backend/src/scheduler.ts` `startLoop` serializes ticks. `backend/src/scheduling/dispatch.ts` `reconcileRuns` selects expired rows, locks them and awaits `finishGap` once per monitor. `dispatchChecks` checks the Redis backlog, passes the reconciliation timestamp to `prepareDispatch`, and publishes after the reservation transaction. `prepareDispatch` can advance the same run ID to a higher attempt. `claimRun` evaluates the deadline against fresh database time.
- `backend/src/modules/checks/runs.ts` `claimRun` locks the monitor and slot, rejects a superseded attempt and applies the tier deadline. `backend/src/queues/index.ts` `dispatchJobId` gives each attempt a different BullMQ ID while the run ID stays fixed. `backend/src/workers/check-worker.ts` `processCheckJob` returns without probing when claim fails.
- `backend/src/modules/checks/runs.ts` `finishGap` advances a missed schedule from the original due anchor and skips elapsed periods. Pending and never-reserved misses may occur before a worker sees the job. Running lease expiry can be WORKER_LOST. A cancelled probe can produce INTERRUPTED, and the target guard can cause MISSED before HTTP. `backend/src/modules/checks/apply.ts` `applyCheck` can reject a stale token or expired lease without a result; recovery depends on later reconciliation. `backend/src/scheduling/policy.ts` `scheduleObservation` normally anchors to observed probe start, skips elapsed periods and uses finish for failure confirmation. A single durable slot per monitor constrains outstanding work.
- In `backend/bench/live.ts` the scheduler, worker instances and ten-second observer share the pool. SQL snapshots are batched. The permit checkpoint may briefly gate a job on a disk write. The source does not show per-job observer queries. Phase 11B did not record distinct delivery reasons, transaction times, query times, acquisition wait, scheduler-loop duration or event-loop lag. The startup DNS interruption happened outside the healthy scaling measurements.

## Bounded live trace

One worker with concurrency 1, PRIORITY, seed 42, 60 s warm-up and [60 s, 180 s) measurement. Both cases use the production scheduling and worker functions, a guarded pool of at most three connections and a fresh namespace in Redis DB 1. The wrapper adds local timings, one scoped sample per 10 s and fixture reads near the boundary and after the drain. Trace data stays in memory during each case. Each case is saved independently. By default the audit opens no database or Redis connection. Re-running the opt-in command retains completed cases.

| Monitors | Status | Processor deliveries | Distinct delivered runs | Stale attempt | Missing slot | Deadline rejection | Starts | Done | Gaps | Pre-probe observed | Post-probe / unknown |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | complete | 39 | 39 | 0 | 0 | 0 | 39 | 39 | 0 | 0 | 0 / 0 |
| 100 | complete | 300 | 118 | 119 | 179 | 0 | 2 | 2 | 186 | 186 | 0 / 0 |

| Monitors | Tier | Simulator starts | Non-GAP by finish | GAP by finish | Known due cohort done / GAP |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10 | CRITICAL | 19 | 19 | 0 | 18 / 0 |
| 10 | STANDARD | 10 | 10 | 0 | 10 / 0 |
| 10 | LOW | 10 | 10 | 0 | 10 / 0 |
| 100 | CRITICAL | 0 | 0 | 58 | 0 / 56 |
| 100 | STANDARD | 2 | 2 | 68 | 2 / 63 |
| 100 | LOW | 0 | 0 | 60 | 0 / 3 |

| Monitors | Stage | Unit | n | p50 | p95 |
| ---: | --- | --- | ---: | ---: | ---: |
| 10 | scheduler tick | ms | 94 | 730.58 | 1070.07 |
| 10 | scheduler tick spacing | ms | 94 | 1233.85 | 1575.80 |
| 10 | reconcile pool wait | ms | 94 | 0.16 | 0.25 |
| 10 | reconcile SQL | ms | 376 | 92.66 | 188.62 |
| 10 | reconcile transaction | ms | 94 | 385.68 | 567.01 |
| 10 | reconcile gap statements per tick | count | 94 | 0.00 | 0.00 |
| 10 | reconcile gap SQL total per tick | ms | 94 | 0.00 | 0.00 |
| 10 | prepare pool wait | ms | 94 | 0.11 | 0.16 |
| 10 | prepare SQL | ms | 313 | 94.97 | 190.04 |
| 10 | prepare transaction | ms | 94 | 321.51 | 529.04 |
| 10 | Redis pause lookup | ms | 94 | 2.35 | 3.20 |
| 10 | Redis backlog lookup | ms | 94 | 2.62 | 3.52 |
| 10 | Redis addBulk | ms | 32 | 3.75 | 5.82 |
| 10 | reservation to submit | ms | 39 | 0.13 | 0.17 |
| 10 | submit to worker | ms | 39 | 8.14 | 1793.44 |
| 10 | worker busy | ms | 39 | 1391.41 | 1705.88 |
| 10 | claim pool wait | ms | 39 | 0.14 | 0.22 |
| 10 | claim SQL | ms | 195 | 97.42 | 184.02 |
| 10 | claim transaction | ms | 39 | 516.49 | 695.81 |
| 10 | accepted claim transaction | ms | 39 | 516.49 | 695.81 |
| 10 | rejected claim transaction | ms | 0 | — | — |
| 10 | claim ack to HTTP arrival | ms | 39 | 3.96 | 5.75 |
| 10 | HTTP probe | ms | 39 | 6.00 | 8.00 |
| 10 | persist pool wait | ms | 39 | 0.10 | 0.17 |
| 10 | persist SQL | ms | 357 | 90.26 | 148.20 |
| 10 | persist transaction | ms | 39 | 870.21 | 1106.58 |
| 10 | probe finish to persist ack | ms | 39 | 867.92 | 1103.89 |
| 10 | persistence remaining lease | ms | 40 | 9515.00 | 9600.00 |
| 10 | GAP durable ack lag | ms | 0 | — | — |
| 10 | due to claim | ms | 39 | 1934.79 | 3803.21 |
| 10 | due to gap | ms | 0 | — | — |
| 100 | scheduler tick | ms | 47 | 1550.72 | 4727.80 |
| 100 | scheduler tick spacing | ms | 47 | 2055.72 | 5229.05 |
| 100 | reconcile pool wait | ms | 47 | 0.17 | 0.27 |
| 100 | reconcile SQL | ms | 792 | 86.11 | 164.27 |
| 100 | reconcile transaction | ms | 47 | 1106.02 | 4099.20 |
| 100 | reconcile gap statements per tick | count | 47 | 6.00 | 39.00 |
| 100 | reconcile gap SQL total per tick | ms | 47 | 688.92 | 3632.67 |
| 100 | prepare pool wait | ms | 47 | 0.10 | 0.16 |
| 100 | prepare SQL | ms | 188 | 92.37 | 172.07 |
| 100 | prepare transaction | ms | 47 | 375.19 | 622.86 |
| 100 | Redis pause lookup | ms | 47 | 2.48 | 3.17 |
| 100 | Redis backlog lookup | ms | 47 | 2.63 | 3.78 |
| 100 | Redis addBulk | ms | 47 | 5.35 | 7.11 |
| 100 | reservation to submit | ms | 299 | 0.14 | 0.19 |
| 100 | submit to worker | ms | 300 | 13010.68 | 18663.45 |
| 100 | worker busy | ms | 300 | 324.23 | 503.44 |
| 100 | claim pool wait | ms | 300 | 0.15 | 0.21 |
| 100 | claim SQL | ms | 1030 | 86.83 | 174.43 |
| 100 | claim transaction | ms | 300 | 323.93 | 500.13 |
| 100 | accepted claim transaction | ms | 2 | 406.62 | 470.83 |
| 100 | rejected claim transaction | ms | 298 | 320.89 | 502.41 |
| 100 | claim ack to HTTP arrival | ms | 2 | 4.03 | 4.16 |
| 100 | HTTP probe | ms | 2 | 6.00 | 6.00 |
| 100 | persist pool wait | ms | 2 | 0.09 | 0.12 |
| 100 | persist SQL | ms | 18 | 83.39 | 117.00 |
| 100 | persist transaction | ms | 2 | 751.67 | 833.28 |
| 100 | probe finish to persist ack | ms | 2 | 755.77 | 836.61 |
| 100 | persistence remaining lease | ms | 2 | 9551.00 | 9594.00 |
| 100 | GAP durable ack lag | ms | 186 | 2279.57 | 5200.83 |
| 100 | due to claim | ms | 2 | 19350.34 | 27442.04 |
| 100 | due to gap | ms | 186 | 31793.00 | 63622.00 |

Times are local monotonic durations unless identified as database-clock values. SQL client timings include network, server execution, row decoding and lock waits. Pool acquisition is timed independently. Event-loop lag comes from the runtime histogram across each case. Percentiles cover individual stages. The loopback request handler observes arrival. The worker’s client-side request start and finish are available on retained non-GAP rows only. Scheduler submission is timed locally. Exact Redis server enqueue and database internal waits are unavailable. A successful COMMIT return is a client-visible acknowledgement. Instrumentation adds an async context, timestamp reads and in-memory bookkeeping on the hot path, plus periodic reads through the shared pool. Its incremental overhead was not measured independently.

### 10 monitors

Across the full case, the simulator received 59 requests, with 0 after the nominal stop. The boundary read returned 59 terminal rows and complete drain returned 59. 0 rows appeared after the boundary read. 0 of the late rows have finish timestamps inside the measurement interval. Durable slots at the boundary 0. Fixture rows and Redis keys before setup 0/0 and after cleanup 0/0.

Deliveries covered 39 run IDs and 39 distinct attempts, with 0 redeliveries of the same attempt and 39 acknowledged claims. 0 measured claims lack a terminal row at final read. Due carry-in and carry-out (observations/gaps) 1/0 and 0/0. Probe carry-in/out 0/0. GAP paths none. GAP reasons none.

The samples reached 2 waiting and 1 active Redis jobs, 2 overdue monitors without slots, 3137.70 ms oldest due age, 0 expired slot deadlines, 0 expired worker leases and 0 pool waiters. The scheduler found the Redis admission gate full 0 times and ran up to 1 tick at once. The worker spent 55546.62 ms of the window processing deliveries. Whole-case event-loop delay had 6466 samples and p50/p95/max 25.30/33.69/128.06 ms at 20 ms sampling resolution.

Database due and GAP times use the narrowest midpoint sample. Its round trip was 78.10 ms and the midpoint estimates varied by 398.18 ms. Boundaries involving both clock domains remain approximate within that uncertainty. Successful probe times use the worker wall clock anchored to the local test origin.

Successful run, elapsed ms from case start (rounded)

- target critical-01
- dueMs 59227
- attempt 1
- reservationMs 60079
- submitMs 60080
- enqueueAckMs 60082
- workerStartMs 60566
- claimAckMs 60998
- httpStartMs 61000
- arrivalMs 61001
- httpEndMs 61005
- persistAckMs 61807
- outcome HEALTHY

### 100 monitors

Across the full case, the simulator received 17 requests, with 0 after the nominal stop. The boundary read returned 249 terminal rows and complete drain returned 255. 6 rows appeared after the boundary read. 6 of the late rows have finish timestamps inside the measurement interval. Durable slots at the boundary 19. Fixture rows and Redis keys before setup 0/0 and after cleanup 0/0.

Deliveries covered 118 run IDs and 300 distinct attempts, with 0 redeliveries of the same attempt and 2 acknowledged claims. 0 measured claims lack a terminal row at final read. Due carry-in and carry-out (observations/gaps) 0/64 and 0/0. Probe carry-in/out 0/0. GAP paths no slot 86, PENDING 100. GAP reasons MISSED 186.

The samples reached 38 waiting and 1 active Redis jobs, 54 overdue monitors without slots, 65824.11 ms oldest due age, 19 expired slot deadlines, 0 expired worker leases and 0 pool waiters. The scheduler found the Redis admission gate full 0 times and ran up to 1 tick at once. The worker spent 118946.22 ms of the window processing deliveries. Whole-case event-loop delay had 6542 samples and p50/p95/max 25.30/33.75/59.60 ms at 20 ms sampling resolution.

Database due and GAP times use the narrowest midpoint sample. Its round trip was 81.52 ms and the midpoint estimates varied by 414.58 ms. Boundaries involving both clock domains remain approximate within that uncertainty. Successful probe times use the worker wall clock anchored to the local test origin.

Successful run, elapsed ms from case start (rounded)

- target standard-26
- dueMs 128199
- attempt 1
- reservationMs 134180
- submitMs 134180
- enqueueAckMs 134186
- workerStartMs 147143
- claimAckMs 147549
- httpStartMs 147547
- arrivalMs 147553
- httpEndMs 147553
- persistAckMs 148390
- outcome HEALTHY

GAP run, elapsed ms from case start (rounded)

- target low-19
- dueMs 2837
- gapMs 63019
- gapAckMs 64219
- reason MISSED
- path PENDING
- probeArrival false

- Attempt 1 reservationMs 4663, submitMs 4664, enqueueAckMs 4670, workerStartMs 9236, rejection superseded attempt
- Attempt 2 reservationMs 8627, submitMs 8627, enqueueAckMs 8632, workerStartMs 14982, rejection superseded attempt
- Attempt 3 reservationMs 13200, submitMs 13201, enqueueAckMs 13209, workerStartMs 22635, rejection superseded attempt
- Attempt 4 reservationMs 19553, submitMs 19554, enqueueAckMs 19561, workerStartMs 43191, rejection superseded attempt
- Attempt 5 reservationMs 24546, submitMs 24546, enqueueAckMs 24551, workerStartMs 48403, rejection superseded attempt
- Attempt 6 reservationMs 30425, submitMs 30426, enqueueAckMs 30430, workerStartMs 52709, rejection superseded attempt
- Attempt 7 reservationMs 36551, submitMs 36551, enqueueAckMs 36557, workerStartMs 54594, rejection superseded attempt
- Attempt 8 reservationMs 43180, submitMs 43180, enqueueAckMs 43184, workerStartMs 57744, rejection superseded attempt
- Attempt 9 reservationMs 49173, submitMs 49173, enqueueAckMs 49179, workerStartMs 61628, rejection superseded attempt
- Attempt 10 reservationMs 59177, submitMs 59177, enqueueAckMs 59183, workerStartMs 68670, rejection missing slot

## Diagnosis

The loaded case reproduced pre-probe starvation. The worker was busy for 99.1% of the measurement window. It entered the processor 300 times and acknowledged 2 claims. Of 298 rejected deliveries, 119 had been superseded and 179 had lost their slot by claim time. The 186 traced pre-probe gaps split into 100 expired pending slots and 86 gaps with no reservation for the terminal run. The control completed 39 checks with 0 gaps. The legacy counts reconcile and the live measurement still shows severe loss of coverage.

1. **Pending redispatch and worker claim work.** The loaded median submit-to-worker time was 13010.68 ms (p95 18663.45 ms), while retry eligibility begins at 3,333 ms. The GAP trace shows one run accumulating ten attempts. The first nine became stale before claim and the tenth arrived after deletion. Every rejected claim incurred database work (p95 502.41 ms). This confirms how queue residence turned retries into worker work that could never reach HTTP. [Dispatch and publish](../../backend/src/scheduling/dispatch.ts#L88), [claim](../../backend/src/modules/checks/runs.ts#L78), [worker](../../backend/src/workers/check-worker.ts#L12)

2. **Serial database work and scheduler cadence.** The loaded p95 tick spacing was 5229.05 ms versus 1575.80 ms in the control. At load, p95 time inside GAP statements per reconciliation tick was 3632.67 ms. Each gap can issue an insert, a next-due update and a slot delete before the scheduler moves on to publish fresh reservations. A 5-second Critical window can elapse before the next tick. The trace also shows a per-worker cost for productive checks. Even in the control the p95 claim and persistence transactions were 695.81 and 1106.58 ms. These client-side timings combine sequential round trips, network, server and potential lock time. The trace cannot isolate the Neon engine or network as the source of individual call latency. [Scheduler loop](../../backend/src/scheduler.ts#L10), [reconciliation](../../backend/src/scheduling/dispatch.ts#L34), [GAP writes](../../backend/src/modules/checks/runs.ts#L98), [persistence](../../backend/src/modules/checks/apply.ts#L9)

3. **Redis, pool acquisition, HTTP, leases and harness effects.** The loaded p95 Redis submission was 7.11 ms and worker pool acquisition was 0.21 ms. The scheduler observed 0 full-gate ticks. The instrumented HTTP probes took 6.00 ms at p95 (2 observations). No probe carry-in/out, post-probe gap or sampled expired worker lease explains the measured gap count. Event-loop p95 was 33.75 ms at 20 ms resolution. The trace reproduced the problem without Phase 11B’s in-process checkpoint writes during the measurements. The prior DNS error occurred at startup. Those observations put these hypotheses below scheduling and claim work for this sample.

The failure path is directly observed under load. The samples cannot separate the isolated effects of retry policy, scheduler reconciliation cost and inherent worker transaction service time. They also cannot attribute every missing-slot delivery to a particular prior terminal disposition. 6 loaded rows became visible after the boundary read even though their recorded finish times were inside the window. Each appears once in the final-read finish cohort. The renderer displays wall-clock probe times and monotonic acknowledgements together. Use the monotonic probe arrival to compare the claim and HTTP stages at millisecond precision.

## Smallest next experiment

Test one pending-retry change. Keep a current PENDING attempt eligible to claim while its BullMQ job is still waiting or active. Issue a replacement only when the current job is absent or terminal. Preserve recovery after a failed publication or worker crash, the locked database recheck, single-run identity, deadline and lease rules. Keep Redis I/O outside the database transaction. This should reduce the 119 premature invalidations and the stale work behind them, allowing a larger share of deliveries to reach HTTP.

Repeat the same isolated 100-monitor trace. Compare the 298/300 rejected-delivery baseline, 186 pre-probe gaps and 2 completed observations, with per-tier completions and a check for duplicate results. Watch scheduler tick p95 (4727.80 ms) to see what serial GAP cost remains. Also verify failed publication and worker-loss recovery. The trace gives no measured gain for this proposed change.

