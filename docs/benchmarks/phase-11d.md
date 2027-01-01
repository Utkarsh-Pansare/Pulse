# Phase 11D · Preserve valid queued attempts

Seed 42, PRIORITY, one worker at concurrency 1, guarded `pulse_test`, isolated local Redis DB 1 and the same loopback simulator. The sequential cases use Critical/Standard/Low mixes of 1/3/6 and 5/35/60. Each case has 60 s warm-up and a 120 s half-open measurement window [60 s, 180 s). Queue wait measures local submit to processor entry. The eight-minute and 1,000-start safety caps cover the live invocation.

The scheduler now preserves the exact current BullMQ job while it remains live. It publishes newly due and expired-worker work without waiting on pending-retry lookups. Confirmed missing or terminal entries can be replaced after the scheduler rechecks the same pending generation under the monitor lock. Deferred checks use the existing retry delay and retain the original due time and deadline.

Phase 11C measured 13.01 s median queue wait across tiers at 100 monitors. Any Critical check still queued for 13.01 s has passed its 5 s deadline by at least 8.01 s, even with immediate publication at due time. The regression tests exercise the valid interval after the 3.333 s retry threshold and before hard expiry. The baseline has no per-tier median queue wait.

```powershell
npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11d
```

| Monitors | Phase | Simulator starts | Unique observations | Checks/s | Deliveries / distinct runs / attempts | Rejected / deliveries | Superseded / missing slot | Other rejection reasons | Gaps / pre-probe | Residual slots |
| ---: | --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | ---: |
| 10 | 11C | 39 | 39 | 0.325 | 39 / 39 / 39 | 0 / 39 | 0 / 0 | — | 0 / 0 | 0 |
| 10 | 11D | 38 | 38 | 0.317 | 38 / 38 / 38 | 0 / 38 | 0 / 0 | — | 0 / 0 | 0 |
| 100 | 11C | 2 | 2 | 0.017 | 300 / 118 / 300 | 298 / 300 | 119 / 179 | — | 186 / 186 | 19 |
| 100 | 11D | 84 | 84 | 0.700 | 164 / 164 / 164 | 80 / 164 | 0 / 77 | deadline at claim 3 | 122 / 122 | 31 |

| Monitors | Phase | Oldest overdue age, sampled ms | Queue wait p50 / p95 ms | Tick p95 ms | Tick spacing p95 ms | Reconcile GAP SQL p95 ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 11C | 3137.70 | 8.14 / 1793.44 | 1070.07 | 1575.80 | 0.00 |
| 10 | 11D | 4101.92 | 7.52 / 1269.89 | 828.88 | 1342.90 | 0.00 |
| 100 | 11C | 65824.11 | 13010.68 / 18663.45 | 4727.80 | 5229.05 | 3632.67 |
| 100 | 11D | 51328.11 | 28636.89 / 33800.76 | 1785.27 | 2305.62 | 995.45 |

Oldest due includes monitors with a slot. The 11C trace did not retain a separate age for overdue monitors without a slot. Residual slots include any durable slot seen near the boundary.

| Monitors | Phase | Tier | Starts | Unique observations | Gaps |
| ---: | --- | --- | ---: | ---: | ---: |
| 10 | 11C | CRITICAL | 19 | 19 | 0 |
| 10 | 11C | STANDARD | 10 | 10 | 0 |
| 10 | 11C | LOW | 10 | 10 | 0 |
| 10 | 11D | CRITICAL | 18 | 18 | 0 |
| 10 | 11D | STANDARD | 10 | 10 | 0 |
| 10 | 11D | LOW | 10 | 10 | 0 |
| 100 | 11C | CRITICAL | 0 | 0 | 58 |
| 100 | 11C | STANDARD | 2 | 2 | 68 |
| 100 | 11C | LOW | 0 | 0 | 60 |
| 100 | 11D | CRITICAL | 0 | 0 | 60 |
| 100 | 11D | STANDARD | 8 | 8 | 62 |
| 100 | 11D | LOW | 76 | 76 | 0 |

Phase 11C retained no tier attribution for rejected deliveries or worker wait timings. Both reports give these metrics at the case level.

## Boundary reads and cleanup

| Monitors | Phase | Boundary read reported at ms | Final read reported at ms | Late rows / finished within window | Starts after stop | Full-case starts | Cleanup rows / keys |
| ---: | --- | ---: | ---: | --- | ---: | ---: | --- |
| 10 | 11C | 180967.20 | — | 0 / 0 | 0 | 59 | 0 / 0 |
| 10 | 11D | 180814.49 | 180898.77 | 0 / 0 | 0 | 59 | 0 / 0 |
| 100 | 11C | 180340.41 | — | 6 / 6 | 0 | 17 | 0 / 0 |
| 100 | 11D | 180353.90 | 181755.82 | 5 / 5 | 0 | 128 | 0 / 0 |

The final read follows the bounded drain. Phase 11C did not retain its final read timestamp. Late rows count once using their recorded finish times. A worker delivery, a distinct run, a probe and a terminal result are separate events. The finish windows depend on the clock alignment described in the 11C baseline.

- 11C, 10 monitors recorded 0 redeliveries of the same attempt and 0 duplicate terminal IDs.
- 11D, 10 monitors recorded 0 redeliveries of the same attempt and 0 duplicate terminal IDs.
- 11C, 100 monitors recorded 0 redeliveries of the same attempt and 0 duplicate terminal IDs.
- 11D, 100 monitors recorded 0 redeliveries of the same attempt and 0 duplicate terminal IDs.

## Decision

At 100 monitors, superseded deliveries went from 119 to 0, observations went from 2 to 84, and pre-probe gaps went from 186 to 122. Low gained 76 observations. Critical went from 0 observations and 58 gaps to 0 observations and 60 gaps.

Residual slots went from 19 to 31. The queue wait distribution includes every delivery in each window, so its composition changes as more attempts reach HTTP. The control recorded 39 versus 38 completions under the same settings, and its p95 tick changed as well. The paired samples leave stable capacity and the separate effects of host and database timing unmeasured.

Retain the pending-attempt protection for the verified recovery behavior. The next single experiment would compare worker queue ordering by existing scheduling rank with the same backlog limit. Measure Critical claims before their deadline and per-tier observations and gaps, including Low coverage.

