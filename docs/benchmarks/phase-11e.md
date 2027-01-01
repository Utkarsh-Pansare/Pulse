# Phase 11E · Can queue ordering rescue Critical checks?

## Phase 11D audit

| Monitors | Tier | Targets | Probes | Completed | Pre-probe gaps | Known due cohort done / gap |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 10 | CRITICAL | 1 | 18 | 18 | 0 | 18 / 0 |
| 10 | STANDARD | 3 | 10 | 10 | 0 | 10 / 0 |
| 10 | LOW | 6 | 10 | 10 | 0 | 10 / 0 |
| 100 | CRITICAL | 5 | 0 | 0 | 60 | 0 / 57 |
| 100 | STANDARD | 35 | 8 | 8 | 62 | 8 / 50 |
| 100 | LOW | 60 | 76 | 76 | 0 | 33 / 0 |

The loaded 11D case retained 60 Critical pre-probe gap rows and zero Critical HTTP arrivals. It retained no tier attribution for admissions, publications, deliveries, claim rejections, residual slots or queue latency. Its 28.64 s median wait spanned all tiers. PostgreSQL ranked admission by aged rank, due time and UUID, while the published BullMQ jobs had no priority. The matched control collects the missing evidence.

## Matched traces

Seed 42, PRIORITY, one worker at concurrency 1, 10 and 100 monitors per arm, 60 s warm-up and a [60 s, 180 s) measurement window. Both arms count waiting, active, delayed and prioritized jobs toward the same cap of 40. The treatment maps the existing effective admission rank to BullMQ priorities 1–3, where 1 wins and ties are FIFO. Every treated job has a positive priority. Low ages one tier at 5 s and ties Critical at 10 s at admission. The rank is a snapshot and does not change while the job waits.

```powershell
npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11e --arm control
npm.cmd run bench:diagnose --workspace backend -- --trace --output phase-11e --arm ranked
```

The loaded FIFO control recorded 13 eligible Critical enqueues in the measurement window and 13 terminal Critical gaps that can be located in the queue. This supported running the treatment.

| Arm | Load | Tier | Known due runs | Reserved runs / attempts | Enqueued runs / attempts | Max-rank enqueues | Delivered runs / deliveries | Claimed runs / claims | Probe runs / starts | Done | Gaps | Served / targets |
| --- | ---: | --- | ---: | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- |
| control | 10 | CRITICAL | 18 | 19 / 19 | 19 / 19 | 19 | 19 / 19 | 18 / 18 | 18 / 18 | 18 | 0 | 1 / 1 |
| control | 10 | STANDARD | 10 | 10 / 10 | 10 / 10 | 0 | 10 / 10 | 10 / 10 | 10 / 10 | 10 | 0 | 3 / 3 |
| control | 10 | LOW | 11 | 11 / 11 | 11 / 11 | 0 | 10 / 10 | 10 / 10 | 10 / 10 | 10 | 0 | 6 / 6 |
| control | 100 | CRITICAL | 55 | 16 / 16 | 16 / 16 | 16 | 18 / 18 | 0 / 0 | 0 / 0 | 0 | 59 | 0 / 5 |
| control | 100 | STANDARD | 65 | 72 / 72 | 72 / 72 | 68 | 67 / 67 | 5 / 5 | 5 / 5 | 5 | 63 | 5 / 35 |
| control | 100 | LOW | 54 | 72 / 72 | 72 / 72 | 59 | 76 / 76 | 75 / 75 | 75 / 75 | 75 | 0 | 60 / 60 |
| ranked | 10 | CRITICAL | 17 | 17 / 17 | 17 / 17 | 17 | 17 / 17 | 17 / 17 | 17 / 17 | 17 | 0 | 1 / 1 |
| ranked | 10 | STANDARD | 11 | 11 / 11 | 11 / 11 | 0 | 11 / 11 | 10 / 10 | 10 / 10 | 10 | 0 | 3 / 3 |
| ranked | 10 | LOW | 10 | 10 / 10 | 10 / 10 | 0 | 10 / 10 | 10 / 10 | 10 / 10 | 10 | 0 | 6 / 6 |
| ranked | 100 | CRITICAL | 58 | 3 / 3 | 3 / 3 | 3 | 3 / 3 | 0 / 0 | 0 / 0 | 0 | 60 | 0 / 5 |
| ranked | 100 | STANDARD | 67 | 48 / 48 | 48 / 48 | 48 | 52 / 52 | 11 / 11 | 11 / 11 | 11 | 59 | 9 / 35 |
| ranked | 100 | LOW | 50 | 75 / 75 | 75 / 75 | 75 | 73 / 73 | 72 / 72 | 72 / 72 | 72 | 15 | 57 / 60 |

Due counts are unique observed run IDs from the union of terminal and admission evidence. Due work with neither record is unavailable. Other columns use their own stage timestamps. Publication uses local submit time for window attribution and requires an acknowledgement. Warm-up, drain and timestamp boundaries can make the columns differ.

| Arm | Load | Tier | Due to enqueue ack p50 / p95 ms | Deadline remaining at enqueue p50 / p95 ms | Deadline remaining at delivery p50 / p95 ms | Queue wait p50 / p95 ms | Expired attempts undelivered at stop | Oldest due sampled ms | Residual slots |
| --- | ---: | --- | --- | --- | --- | --- | ---: | ---: | ---: |
| control | 10 | CRITICAL | 1571.30 / 1739.58 | 3061.25 / 4031.08 | 3060.37 / 3989.51 | 4.31 / 87.00 | 0 | 2005.08 | 1 |
| control | 10 | STANDARD | 1202.55 / 1606.90 | 28405.15 / 28860.11 | 28228.29 / 28786.37 | 42.69 / 1161.99 | 0 | 3102.48 | 0 |
| control | 10 | LOW | 1400.87 / 1796.34 | 58231.67 / 58991.70 | 57834.98 / 58983.59 | 4.13 / 1281.73 | 0 | 2412.79 | 1 |
| control | 100 | CRITICAL | 2394.54 / 5689.95 | 2231.03 / 3385.03 | -26201.00 / -17768.85 | 26039.39 / 34642.10 | 1 | 6448.45 | 0 |
| control | 100 | STANDARD | 12980.68 / 18185.24 | 16620.61 / 24749.68 | -10933.94 / 193.54 | 29666.52 / 35244.70 | 10 | 33128.58 | 9 |
| control | 100 | LOW | 12882.95 / 17770.97 | 46659.04 / 53147.06 | 18180.24 / 25546.69 | 29392.86 / 34880.82 | 0 | 51313.15 | 20 |
| ranked | 10 | CRITICAL | 1600.24 / 1718.75 | 3064.22 / 4051.59 | 3062.08 / 4025.00 | 2.91 / 1192.56 | 0 | 1451.74 | 0 |
| ranked | 10 | STANDARD | 1086.61 / 1694.79 | 28577.85 / 28905.41 | 28573.78 / 28866.26 | 5.70 / 1118.00 | 0 | 259.66 | 1 |
| ranked | 10 | LOW | 767.04 / 1698.79 | 58419.46 / 59100.59 | 58223.48 / 59024.77 | 2.67 / 1392.36 | 0 | 965.19 | 0 |
| ranked | 100 | CRITICAL | 4997.92 / 5322.77 | -345.58 / 533.58 | -7477.08 / -6517.37 | 7052.22 / 8089.25 | 0 | 9247.01 | 0 |
| ranked | 100 | STANDARD | 29452.53 / 32242.20 | 109.63 / 16976.15 | -1977.84 / 8681.08 | 3039.98 / 97797.52 | 1 | 35899.77 | 0 |
| ranked | 100 | LOW | 25793.59 / 34623.79 | 33858.76 / 48258.62 | 31229.75 / 42033.42 | 4040.14 / 8763.24 | 0 | 61294.95 | 6 |

Deadline slack translates PostgreSQL due times into the local monotonic clock using observed midpoint samples. Classification brackets deadline uncertainty with the earliest and latest offsets consistent with the sampled round trips. Queue wait uses local submit to processor entry. An attempt can expire without delivering and therefore contribute no queue-wait sample. The accepted-only distribution is also retained in JSON.

| Arm | Load | Tier | Rejected / delivered | Rejection reasons | Eligible / expired / uncertain enqueues | Pre-probe gaps by first observed loss stage |
| --- | ---: | --- | --- | --- | --- | --- |
| control | 10 | CRITICAL | 0 / 19 | — | 19 / 0 / 0 | — |
| control | 10 | STANDARD | 0 / 10 | — | 10 / 0 / 0 | — |
| control | 10 | LOW | 0 / 10 | — | 11 / 0 / 0 | — |
| control | 100 | CRITICAL | 18 / 18 | missing slot 18 | 13 / 2 / 1 | before reservation 43, enqueue after deadline 2, enqueue deadline uncertain 1, expired waiting for worker 13 |
| control | 100 | STANDARD | 62 / 67 | missing slot 59, deadline at claim 3 | 72 / 0 / 0 | expired waiting for worker 55, expired queued without delivery 8 |
| control | 100 | LOW | 0 / 76 | — | 72 / 0 / 0 | — |
| ranked | 10 | CRITICAL | 0 / 17 | — | 17 / 0 / 0 | — |
| ranked | 10 | STANDARD | 0 / 11 | — | 11 / 0 / 0 | — |
| ranked | 10 | LOW | 0 / 10 | — | 10 / 0 / 0 | — |
| ranked | 100 | CRITICAL | 3 / 3 | missing slot 3 | 1 / 1 / 1 | before reservation 57, enqueue deadline uncertain 1, enqueue after deadline 1, expired waiting for worker 1 |
| ranked | 100 | STANDARD | 41 / 52 | missing slot 27, deadline at claim 14 | 20 / 17 / 11 | before reservation 22, enqueue after deadline 17, enqueue deadline uncertain 11, expired waiting for worker 7, worker deadline uncertain 2 |
| ranked | 100 | LOW | 0 / 73 | — | 75 / 0 / 0 | expired queued without delivery 15 |

| Arm | Load | Checks/s | Tick p95 ms | Residual slots | Late rows / in-window | Final read elapsed ms | Full starts / after stop | Repeated deliveries / duplicate terminal IDs | Owned rows / keys left |
| --- | ---: | ---: | ---: | ---: | --- | ---: | --- | --- | --- |
| control | 10 | 0.317 | 783.49 | 2 | 1 / 0 | 180921.44 | 59 / 1 | 0 / 0 | 0 / 0 |
| control | 100 | 0.667 | 1761.24 | 29 | 1 / 0 | 181471.20 | 125 / 1 | 0 / 0 | 0 / 0 |
| ranked | 10 | 0.308 | 781.51 | 1 | 1 / 0 | 180976.28 | 59 / 1 | 0 / 0 | 0 / 0 |
| ranked | 100 | 0.692 | 2450.53 | 6 | 1 / 0 | 181313.26 | 131 / 1 | 0 / 0 | 0 / 0 |

At 100 monitors, control served these Critical targets (completed / gaps). critical-01 0/12, critical-02 0/12, critical-03 0/12, critical-04 0/11, critical-05 0/12. Older jobs from other tiers entered the worker while a Critical gap run was still eligible in 12 cases. Newer jobs from other tiers did so in 0 cases.

At 100 monitors, ranked served these Critical targets (completed / gaps). critical-01 0/12, critical-02 0/12, critical-03 0/12, critical-04 0/12, critical-05 0/12. Older jobs from other tiers entered the worker while a Critical gap run was still eligible in 0 cases. Newer jobs from other tiers did so in 0 cases.

## Decision

The matched FIFO control located 43 of 59 Critical gaps before reservation. 2 were published after expiry and 1 straddled the clock bounds at publication. 13 had an eligible publication and expired while waiting or remained undelivered at expiry. This confirms queue delay as one loss stage and leaves most observed Critical losses upstream of the queue.

Loaded completions changed from 80 to 83. Critical coverage went from 0/5 to 0/5, with 59 and 60 gaps. Standard completions changed from 5 to 11 and Low completions from 75 to 72. Low gaps changed from 0 to 15. The Standard queue wait slow tail is visible alongside the lower overall median. The aged admission rank placed 75/75 loaded Low publications and 48/48 Standard publications in the same top bucket as Critical. Equal-rank jobs are served in publication order.

Keep admission-rank queue ordering benchmark-only. It left Critical unserved in the loaded case and increased Low gaps.

Faster observed deliveries exclude attempts that expired without worker entry. The paired windows provide one short observation at each load, with a separate warm-up and drain. They leave stable capacity and causal attribution for the upstream reservation losses unmeasured.


JSON contains per-monitor counts for all tiers, complete timing distributions, duplicate identities and cleanup counts. Final reads follow bounded drain. Late visibility is reported separately from probe and finish windows.

