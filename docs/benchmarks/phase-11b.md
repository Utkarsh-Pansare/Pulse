# Phase 11B · Live pipeline benchmark

Report version 1. Seed 42. Code fingerprint **bf20126234987022c11f7eb746514296b8aec75abfdd06e7855d87072d2f210a**. Suite **default**.

## Reproduce

```powershell
npm.cmd run bench:test --workspace backend
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd run bench:live --workspace backend -- --plan
wsl -d Ubuntu -- redis-cli ping
npm.cmd run bench:live --workspace backend -- --default --resume
git diff --check
```

The default suite uses one scheduler and one, two or four real BullMQ Worker instances in one Node process. Each worker has concurrency 1 and shares one guarded pool (maximum 3 connections). Measurements include combined driver, simulator and worker-process CPU and RSS. Per-worker CPU and RSS, actual database writes, Neon usage and region are unavailable. Persisted rows count result records only.

Times are monotonic milliseconds from the start of each case unless stated otherwise. Simulator arrivals are counted as actual probe starts at the loopback endpoint. Starts, completions and gaps use half-open windows and separate timestamps. Enqueue-to-worker-start uses the BullMQ job creation timestamp and processor entry on the same clock. Due-to-start compares the local probe clock with the database due time after midpoint clock-offset correction. The correction has RTT uncertainty and does not turn a cross-host measurement into an exact timestamp.

A batched committed-row read on the same monotonic clock gives an upper bound on incident visibility, including the polling interval and network/read time. A late result means its upper bound is at or after outage end. Actual commit acknowledgement latency is unavailable. The simulator changes a target at the recorded onset and end. Only scheduled checks run. The mode uses 5/30/60-second base intervals, production confirmation rules and seeded initial phases.

## Live results

| Case / window | Workers | Starts | Completed | Gaps | Failed | Checks/s | First / last minute checks/s | Pending slots |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| priority-1 / scaling (complete) | 1 | 8 | 8 | 300 | 0 | 0.044 | 0.05 / 0.083 | 18 |
| priority-1 / savings (complete) | 1 | 13 | 13 | 191 | 0 | 0.108 | 0.067 / 0.15 | 19 |
| priority-2 / scaling (complete) | 2 | 86 | 86 | 210 | 0 | 0.478 | 0.467 / 0.45 | 23 |
| priority-4 / scaling (complete) | 4 | 198 | 198 | 126 | 0 | 1.1 | 1.1 / 1 | 29 |
| detection / detection (complete) | 1 | 158 | 158 | 0 | 104 | 0.722 | 0.733 / 0.717 | 1 |
| adaptive-1 / savings (complete) | 1 | 5 | 5 | 184 | 0 | 0.042 | 0.067 / 0.017 | 10 |

| Case / window | Tier | Starts | Completed | Due-to-start p50 / p95 ms (n) | Enqueue-to-worker p50 / p95 ms (n) | HTTP duration p50 / p95 ms (n) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| priority-1 / scaling | CRITICAL | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| priority-1 / scaling | STANDARD | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| priority-1 / scaling | LOW | 8 | 8 | 41729 / 51723 (8) | 12959 / 14778 (8) | 6 / 8 (8) |
| priority-1 / savings | CRITICAL | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| priority-1 / savings | STANDARD | 3 | 3 | 26620 / 27114 (3) | 19366 / 20681 (3) | 6 / 8 (3) |
| priority-1 / savings | LOW | 10 | 10 | 44911 / 56227 (10) | 12470 / 21515 (10) | 6 / 9 (10) |
| priority-2 / scaling | CRITICAL | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| priority-2 / scaling | STANDARD | 29 | 29 | 20372 / 28611 (29) | 7423 / 10086 (29) | 5 / 6 (29) |
| priority-2 / scaling | LOW | 57 | 57 | 42506 / 58624 (57) | 5633 / 8370 (57) | 5 / 10 (57) |
| priority-4 / scaling | CRITICAL | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| priority-4 / scaling | STANDARD | 79 | 79 | 18007 / 28936 (79) | 5772 / 7959 (79) | 4 / 7 (79) |
| priority-4 / scaling | LOW | 119 | 119 | 25607 / 43393 (119) | 5108 / 7870 (119) | 5 / 7 (119) |
| detection / detection | CRITICAL | 158 | 158 | 1889 / 3820 (158) | 102 / 2358 (158) | 5 / 7 (158) |
| detection / detection | STANDARD | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| detection / detection | LOW | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| adaptive-1 / savings | CRITICAL | 0 | 0 | — / — (0) | — / — (0) | — / — (0) |
| adaptive-1 / savings | STANDARD | 4 | 4 | 27456 / 30115 (4) | 11839 / 13501 (4) | 5 / 6 (4) |
| adaptive-1 / savings | LOW | 1 | 1 | 46768 / 46768 (1) | 11605 / 11605 (1) | 9 / 9 (1) |

| Case / window | Overdue first / last min avg | Queue first / last min avg | Due-to-start p95 first / last min ms | Process CPU s | Peak sampled RSS MiB | Flags |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| priority-1 / scaling | 44.17 / 41 | 32.5 / 35.17 | 51723 / 51220 | 5.56 | 94 | coverage gaps, rising queue depth |
| priority-1 / savings | 33.17 / 35.5 | 31.5 / 34.5 | 27114 / 56227 | 2.88 | 68 | coverage gaps, rising overdue backlog, rising queue depth, rising due-to-start p95 |
| priority-2 / scaling | 30.5 / 23.5 | 30.5 / 34 | 58624 / 56044 | 8.56 | 94 | coverage gaps, rising queue depth |
| priority-4 / scaling | 13.5 / 18.83 | 28.83 / 27.17 | 40283 / 39615 | 9.69 | 96 | coverage gaps, rising overdue backlog |
| detection / detection | 0.5 / 0.71 | 0.67 / 0.57 | 2759 / 3820 | — | 115 | rising due-to-start p95 |
| adaptive-1 / savings | 34.33 / 41.17 | 35.5 / 35.17 | 30115 / 46768 | 3.69 | 70 | coverage gaps, rising overdue backlog, rising due-to-start p95 |

## Sustained Critical detection

| Status | Detected / injected | Missed | Incomplete | Late bound | False alarms | Upper-bound p95 / worst ms | Poll RTT p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| failed | 0 / 0 | 0 | 0 | 0 | 0 | — / — | — |
| complete | 20 / 20 | 0 | 0 | 0 | 0 | 13673 / 14159 | 124 |

Nominal visibility polling cadence 1000 ms plus read time. NFR-01 targets sustained Critical p95 below 15 seconds to actual commit. NFR-02 targets zero sustained Critical misses. Evaluate only completed, sustained episodes.

## Healthy probe savings

Warmed comparison inconclusive or pending. Observed weighted difference 61.54%. Valid warmed savings unavailable.

| Tier | Priority starts | Adaptive starts | Observed difference |
| --- | ---: | ---: | ---: |
| CRITICAL | 0 | 0 | unavailable |
| STANDARD | 3 | 4 | -33.33% |
| LOW | 10 | 1 | 90% |

NFR-11 targets 30–50% fewer checks while retaining detection reliability. The savings windows use healthy traffic. NFR-03 concerns sustainable throughput. The 100-target mix offers 3.167 scheduled checks/s before overhead, and single-run measurements at this load cannot establish scaling or capacity. There is no capacity inference from Phase 11A.

## Attempts and cleanup

| Case | Status | Live elapsed s | Actual starts / permits | Minimum Low streak at savings boundary | Rows before / after | Keys before / after | Duplicate outcomes | Issue |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| priority-1 | complete | 846.9 | 65 / 2335 | 0 | 0 / 0 | 0 / 0 | 0 | — |
| priority-2 | complete | 251.18 | 149 / 1074 | — | 0 / 0 | 0 / 0 | 0 | — |
| priority-4 | complete | 246.48 | 308 / 924 | — | 0 / 0 | 0 / 0 | 0 | — |
| detection | failed | 0.14 | 0 / 0 | — | — / 0 | — / 0 | — | Could not connect to and verify pulse_test (ENOTFOUND). |
| detection | complete | 231.99 | 165 / 165 | — | 0 / 0 | 0 / 0 | 0 | — |
| adaptive-1 | complete | 843.17 | 48 / 2404 | 0 | 0 / 0 | 0 / 0 | 0 | — |

priority-1 checkpoint correction. Normal worker abort during teardown mislabeled the run as probe-cap truncation. All 85 samples, both complete measurement windows, and zero-row and zero-key cleanup were verified. The only runner behavior change distinguishes normal shutdown from exhausted permits. The measured data were retained verbatim. The original disposition and source fingerprint are retained in JSON.

priority-2 checkpoint correction. The full scaling window was recorded. A scoped cleanup transaction hit a foreign-key conflict while shutting down. A guarded cleanup after the workers exited verified zero remaining rows; the original error and all measured samples were preserved. The final raw read captured 396 result rows; the later cleanup inventory contained 398. The two late rows were not included in the measurement snapshot. Dispatch admission and the measurement configuration were unchanged; intake gating and monitor locking apply during shutdown and cleanup. The original disposition and source fingerprint are retained in JSON.

Host win32 10.0.26300 x64, Intel(R) Core(TM) i7-9750HF CPU @ 2.60GHz, 12 logical CPUs, 8 GiB RAM. Node v22.12.0, npm 10.9.0. Per-attempt metadata is retained in JSON.

The optional capacity sweep was excluded from the default suite. Phase 11A evidence is in [the separate offline report](phase-11a.md). Sanitized samples, units, target phases, outage episodes and per-case observations are in [phase-11b.json](phase-11b.json).

## Interpretation and verification

- The five default cases completed with 735 simulator arrivals and 40 min 19.876 s of summed live-case time, including setup and cleanup. No capacity run was attempted.
- More workers improved measured completion rate on the 100-monitor workload, from 0.044 checks/s with one to 1.100 checks/s with four. The four-worker arm stayed below nominal demand of 3.167 checks/s and had 126 gaps. Its average overdue count increased from 13.50 to 18.83 between the first and last measurement minutes even as queue depth fell. These runs did not establish a stable 100-monitor baseline under the tested configuration.
- The live detection case observed all 20 sustained Critical incidents. The p95 committed-row visibility bound of 13.673 s was under the 15 s target in this run, with zero misses. The exact commit acknowledgement time is unavailable. CPU for the exact detection window is unavailable because its dynamic warm-up endpoint lacked an aligned CPU sample. Combined process samples remain in JSON.
- The healthy windows recorded 13 Priority and 5 Adaptive starts. Neither arm reached ten healthy completions on any Low monitor at the warm-up boundary. The raw 61.54% difference is inconclusive as a measure of warmed adaptive savings. Standard starts increased from 3 to 4, and neither healthy measurement window registered a Critical arrival. Healthy savings under normal coverage remain unmeasured.
- An initial detection attempt stopped before fixture setup when the test database hostname returned `ENOTFOUND`. The normal resolver recovered and the resumed attempt completed. The Priority checkpoint corrections retained their original fingerprints and dispositions, along with the reason for retaining their measured windows. The two-worker raw snapshot excludes two rows that appeared during teardown after its final read.
- All 13 benchmark tests, benchmark and backend typechecking, the backend build and `git diff --check` passed. Independent arithmetic recomputed counts, throughput, p95s and savings from raw samples. Both Phase 11A artifact hashes were unchanged. All owned fixtures and Redis keys were verified absent after cleanup.
