# Phase 11A · Scheduling benchmark

## Reproduce

Run from the repository root in Windows PowerShell.

```powershell
npm.cmd run bench:test --workspace backend
npm.cmd run bench:compare --workspace backend -- --seed 42
npm.cmd run bench:compare --workspace backend -- --seed 42
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
wsl -d Ubuntu -- redis-cli ping
npm.cmd run bench:smoke --workspace backend
git diff --check
```

Host win32 10.0.26300 x64, Intel(R) Core(TM) i7-9750HF CPU @ 2.60GHz, 12 logical CPUs, 8 GiB RAM. Node v22.12.0, npm 10.9.0.

## Offline model

Workload v1, seed 42. Configuration and frozen episodes are in [phase-11a.json](phase-11a.json).

```json
{
  "warmupMs": 720000,
  "windowMs": 1800000,
  "slots": 10,
  "priorityAgingMs": 5000,
  "baseIntervalsMs": {
    "CRITICAL": 5000,
    "STANDARD": 30000,
    "LOW": 60000
  },
  "requestDurationMinMs": 80,
  "requestDurationMaxMs": 600
}
```

- Each mode started with the same staggered due times. Its healthy warm-up state was cloned for both 30-minute scenarios. All timestamps are virtual milliseconds. Episode times are relative to the measurement window.
- A probe samples the target at start. Starts at onset fail and starts at the outage end succeed. The interval is half-open. Completions and gaps are counted at their own event time, so boundary-spanning attempts and completions can differ. Dispatch delay is start minus due; intervals use consecutive starts inside the window.
- Production functions supply initial due times, next times, incident transitions and base ranks. The offline driver models the SQL aging rank, eligibility and missed-slot rule. Dispatch is instantaneous when a slot is free. It does not model production polling, rate limits, locks, leases, network, queueing infrastructure or database commits.
- Each confirmation is matched at most once using its first failed probe start. A confirmation at or after the episode end is late and still counts as detected. Unmatched confirmations count as false alarms. Percentiles use nearest rank over detected episodes only.

| Mode | Warm-up starts | Warm-up completions | Warm-up gaps | Minimum healthy Low streak |
| --- | ---: | ---: | ---: | ---: |
| FIXED | 2280 | 2280 | 0 | 12 |
| PRIORITY | 2280 | 2280 | 0 | 12 |
| ADAPTIVE | 1975 | 1975 | 0 | 11 |

| Scenario | Mode | Starts | Done | Gaps | Pending at end | Dispatch p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| healthy | FIXED | 5700 | 5700 | 0 | 0 | 0 |
| outages | FIXED | 5725 | 5724 | 0 | 1 | 0 |
| healthy | PRIORITY | 5700 | 5700 | 0 | 0 | 0 |
| outages | PRIORITY | 5725 | 5724 | 0 | 1 | 0 |
| healthy | ADAPTIVE | 3750 | 3750 | 0 | 0 | 0 |
| outages | ADAPTIVE | 3868 | 3867 | 0 | 1 | 0 |

| Scenario | Mode | Tier | Starts | Done | Gaps | In flight | Waiting | Dispatch p95 ms | Interval p50 / p95 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| healthy | FIXED | CRITICAL | 1800 | 1800 | 0 | 0 | 0 | 0 | 5000 / 5000 |
| healthy | FIXED | STANDARD | 2100 | 2100 | 0 | 0 | 0 | 0 | 30000 / 30000 |
| healthy | FIXED | LOW | 1800 | 1800 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| outages | FIXED | CRITICAL | 1814 | 1813 | 0 | 1 | 0 | 0 | 5000 / 5000 |
| outages | FIXED | STANDARD | 2106 | 2106 | 0 | 0 | 0 | 0 | 30000 / 30000 |
| outages | FIXED | LOW | 1805 | 1805 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| healthy | PRIORITY | CRITICAL | 1800 | 1800 | 0 | 0 | 0 | 0 | 5000 / 5000 |
| healthy | PRIORITY | STANDARD | 2100 | 2100 | 0 | 0 | 0 | 0 | 30000 / 30000 |
| healthy | PRIORITY | LOW | 1800 | 1800 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| outages | PRIORITY | CRITICAL | 1814 | 1813 | 0 | 1 | 0 | 0 | 5000 / 5000 |
| outages | PRIORITY | STANDARD | 2106 | 2106 | 0 | 0 | 0 | 0 | 30000 / 30000 |
| outages | PRIORITY | LOW | 1805 | 1805 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| healthy | ADAPTIVE | CRITICAL | 1800 | 1800 | 0 | 0 | 0 | 0 | 5000 / 5000 |
| healthy | ADAPTIVE | STANDARD | 1050 | 1050 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| healthy | ADAPTIVE | LOW | 900 | 900 | 0 | 0 | 0 | 0 | 120000 / 120000 |
| outages | ADAPTIVE | CRITICAL | 1814 | 1813 | 0 | 1 | 0 | 0 | 5000 / 5000 |
| outages | ADAPTIVE | STANDARD | 1108 | 1108 | 0 | 0 | 0 | 0 | 60000 / 60000 |
| outages | ADAPTIVE | LOW | 946 | 946 | 0 | 0 | 0 | 0 | 120000 / 120000 |

| Scenario | Critical savings | Standard savings | Low savings | Weighted overall savings |
| --- | ---: | ---: | ---: | ---: |
| healthy | 0% | 50% | 50% | 34.21% |
| outages | 0% | 47.39% | 47.59% | 32.44% |

| Mode | Outages injected | Detected | Missed | Late | False alarms | p95 ms (samples) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FIXED | 46 | 38 | 8 | 1 | 0 | 37750 (38) |
| PRIORITY | 46 | 38 | 8 | 1 | 0 | 37750 (38) |
| ADAPTIVE | 46 | 36 | 10 | 1 | 0 | 59462 (36) |

| Mode | Tier / length | Injected | Detected | Missed | Late | p95 ms (samples) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| FIXED | CRITICAL short | 10 | 2 | 8 | 1 | 3476 (2) |
| FIXED | CRITICAL sustained | 20 | 20 | 0 | 0 | 7079 (20) |
| FIXED | STANDARD short | 4 | 4 | 0 | 0 | 27944 (4) |
| FIXED | STANDARD sustained | 4 | 4 | 0 | 0 | 34874 (4) |
| FIXED | LOW short | 4 | 4 | 0 | 0 | 36092 (4) |
| FIXED | LOW sustained | 4 | 4 | 0 | 0 | 37976 (4) |
| PRIORITY | CRITICAL short | 10 | 2 | 8 | 1 | 3476 (2) |
| PRIORITY | CRITICAL sustained | 20 | 20 | 0 | 0 | 7079 (20) |
| PRIORITY | STANDARD short | 4 | 4 | 0 | 0 | 27944 (4) |
| PRIORITY | STANDARD sustained | 4 | 4 | 0 | 0 | 34874 (4) |
| PRIORITY | LOW short | 4 | 4 | 0 | 0 | 36092 (4) |
| PRIORITY | LOW sustained | 4 | 4 | 0 | 0 | 37976 (4) |
| ADAPTIVE | CRITICAL short | 10 | 2 | 8 | 1 | 3476 (2) |
| ADAPTIVE | CRITICAL sustained | 20 | 20 | 0 | 0 | 7079 (20) |
| ADAPTIVE | STANDARD short | 4 | 3 | 1 | 0 | 19825 (3) |
| ADAPTIVE | STANDARD sustained | 4 | 4 | 0 | 0 | 59462 (4) |
| ADAPTIVE | LOW short | 4 | 3 | 1 | 0 | 36092 (3) |
| ADAPTIVE | LOW sustained | 4 | 4 | 0 | 0 | 87439 (4) |

The one-slot contention fixture dispatched FIXED as LOW → STANDARD → CRITICAL and PRIORITY as CRITICAL → STANDARD → LOW. At 10000 ms of waiting, Low tied a fresh Critical check on rank and won on its earlier due time. These slots are virtual.
The separate isolated-failure fixture opened 0 incidents after 1 failed check and its healthy confirmation.

NFR targets remain unverified by the model. NFR-01 targets p95 under 15 s to an actual incident commit for sustained Critical outages. NFR-02 aims for zero sustained Critical misses and no incident from a single failure. NFR-03 concerns sustainable throughput and backlog. NFR-11 targets 30–50% fewer checks while meeting detection targets. Fewer requests can increase misses. The tables retain those trade-offs.

## Live pipeline smoke

Status **passed**. This is a sequential wiring check using the guarded test database, an isolated Redis queue, one worker and the local seeded simulator. It does not measure adaptive savings, commit latency, queue delay or capacity.

```json
{
  "seed": 42,
  "workers": 1,
  "concurrency": 1,
  "rate": 20,
  "tickMs": 500,
  "priorityAgingMs": 5000,
  "leaseMs": 10000,
  "maximumModeMs": 30000,
  "stopSchedulingAtMs": 18000,
  "targetPath": "/healthy"
}
```

| Mode | Elapsed ms | Simulator requests | Critical / Standard / Low persisted checks | Gaps | Pending slots | Duplicate check run IDs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| FIXED | 3632 | 3 | 1 / 1 / 1 | 0 | 0 | 0 |
| PRIORITY | 3559 | 3 | 1 / 1 / 1 | 0 | 0 | 0 |
| ADAPTIVE | 3543 | 3 | 1 / 1 / 1 | 0 | 0 | 0 |

Fixture-scope Redis keys before / after 0 / 0. Fixture-scope database rows before and after are recorded in JSON.
