# Pulse — Functional and non-functional requirements

**Repository path** `docs/REQUIREMENTS.md` · MVP specification · 28 December 2026

Use these IDs in phase documents and tests. Implement only the assigned phase. This specification consolidates the earlier Day 1 and FR/NFR drafts. Product scope lives in `docs/PROJECT.md`.  

**Audience** — Developers monitoring their own approved HTTP health endpoints from a single location.

**Goal** — Reduce requests to stable endpoints while detecting sustained critical outages promptly. Report missed outages and delays alongside any savings.

A **monitor** defines what to check. A **check** is one scheduled or manual observation. An **incident** groups failures from confirmation through recovery.

## 1. Functional requirements

The rules below define observable behavior. Scheduling intervals are MVP defaults. Benchmark targets are evaluated separately from correctness tests.

### FR-01 · Accounts and ownership

- Support registration with a unique email, sign-in, sign-out, profile updates and password changes.
- Restrict monitors, results, incidents and live updates to their owner. Apply a configurable monitor limit per account.
- **Test** — Register two accounts. Reject a duplicate email and deny the second account access to the first account’s data.

### FR-02 · Monitor management

- Let owners create, list, view, edit, pause, resume, archive and manually check monitors. Rate-limit manual checks. Permit them only on active monitors without another check in progress. Label them manual and keep them out of scheduled metrics, streaks, incident transitions and next-check calculations.
- Collect name, approved URL, priority, scheduling mode, latency threshold and notification preference. Show the expected interval before saving.
- Start active with health Unknown and schedule the first check within one normal interval under available capacity. Keep monitoring active when the browser closes. Pause stops new checks and preserves history. Resume resets observation streaks. Archiving stops monitoring and retains history. Neither pause nor archive implies recovery. Preserve open incidents on pause. Require resolution before archive. For a different endpoint, create a new monitor to keep histories separate. Reject results from before a pause or configuration change when updating current state.
- **Test** — Pause a monitor with an open incident. Verify no new requests start, the timeline remains accessible and no recovery alert is sent.

### FR-03 · Health checks

- Send GET requests to approved endpoints with a two-second deadline from request start through receipt of final response headers. Do not follow redirects. Release the response body without storing it. Accept a slow threshold strictly between 0 and 2,000 ms. Count timely 2xx responses as successful. Label them Degraded if slower than the configured threshold, otherwise Healthy.
- Count unexpected HTTP status, DNS failure, connection failure or timeout as a failed observation. Record a missed observation as a coverage gap. A worker crash alone cannot advance a failure streak. Show stale data when a scheduled observation is overdue beyond its deadline.
- Use UTC for timestamps and milliseconds for durations. Store monitor and run IDs, scheduled/start/end timestamps, duration, outcome, HTTP status when available and error category.
- **Test** — With a 500 ms threshold, classify a 150 ms HTTP 200 as Healthy, a 900 ms HTTP 200 as Degraded, and a response still pending at two seconds as a timeout.

### FR-04 · Scheduling

- Support fixed intervals, priority ordering and adaptive intervals. Use the normal intervals below for the fixed benchmark. Fixed mode processes due checks in deadline order. Priority mode adds criticality and aging. Adaptive mode also changes intervals.
- After ten consecutive healthy checks in adaptive mode, use the stable interval. A degraded response clears the streak and restores the normal interval.
- In every mode, schedule confirmation from completion of the first failed check. During an open outage use the normal interval. Stagger initial checks across time. Compute regular due times from the previous scheduled check’s actual start. For confirmation, use the first failure’s finish time instead. Skip obsolete intervals after downtime and record gaps without issuing a burst of catch-up requests.

| Priority | Normal | Stable in adaptive mode | Confirmation delay |
|---|---:|---:|---:|
| Critical | 5 s | 5 s | 2 s |
| Standard | 30 s | 60 s | 5 s |
| Low | 60 s | 120 s | 10 s |

The confirmation delay overrides the normal interval for exactly one observation. An open incident stays on the normal interval, including during recovery. After resolution restart the stability streak at zero.

**Test** — Ten healthy standard checks move the adaptive interval from 30 to 60 seconds. One degraded success restores 30 seconds. A first failure triggers confirmation after five seconds.

### FR-05 · Incident lifecycle

- Mark the first failure Suspected. A success clears suspicion. Two consecutive failures open one incident. Further failures keep it open.
- The first success during an outage starts recovery. Another success resolves it. A failure during recovery returns the same incident to Down.
- Record first failure, confirmation, first recovery success and confirmed resolution. A failed recovery keeps the same incident ID. Only distinct completed scheduled checks advance counters. Coverage gaps contribute no observations. Degraded responses count as successes for outage detection.
- **Test** — Failure, failure, failure, success, failure, success, success must produce one opening and one resolution.

### FR-06 · Notifications

- Display incident changes on the dashboard. When email is enabled, queue one opening and one recovery notification per incident.
- Record delivery attempts separately. Retry temporary delivery failures up to a configured limit, then show the delivery failure.
- **Test** — Simulate an unavailable email provider. Verify checks continue, the incident remains visible and retries stop at the configured limit.

### FR-07 · Dashboard and analytics

- Show current status, latest check, next scheduled check, stale results, active incidents and live updates.
- Provide a monitor timeline and filters for one hour, 24 hours, seven days and 30 days.
- Report response latency percentiles, check success rate, observed incident duration and recovery time. Show coverage gaps and the available history for each range.
- **Test** — For eight successful checks, two failed checks and one missed job, display 80% check success and one coverage gap. Do not label this percentage as time-based uptime.

### FR-08 · Controlled failure simulator

- Provide local healthy, slow, HTTP 500/503, timeout, intermittent failure, gradual slowdown and recovery scenarios.
- Record the injected event times independently of Pulse. Replay identical timelines across scheduling policies.
- **Test** — Replay a seeded outage twice and verify identical planned outage times and durations.

### Cross-module acceptance example

A critical monitor has a five-second interval. All times below are seconds after the simulator injects an outage. Assume negligible scheduling and commit delays.

| Time | Observation | Expected effect |
|---|---|---|
| 4–6 | First request times out | Suspected. Confirmation due at 8 |
| 8–10 | Confirmation times out | Open one incident and queue one enabled alert. Next check due at 13 |
| 11 | Same confirmation result replayed | No change |
| 13 | Fast HTTP 200 | Recovering. Keep incident open |
| 18 | Fast HTTP 200 | Resolve and queue one enabled recovery alert |

## 2. Non-functional requirements

The following are proposed acceptance criteria for the MVP. Performance figures are test targets, not measured results or contractual guarantees.

| ID | Quality | Requirement | Verification |
|---|---|---|---|
| NFR-01 | Detection latency | Target p95 under 15 seconds for detected critical outages lasting at least 30 seconds. | Measure from injected onset to incident commit, excluding email delivery. Report missed outages separately. |
| NFR-02 | Detection reliability | Aim for zero missed sustained critical outages in controlled runs. A single isolated failure must produce no incident. | Compare injected events against incidents. Report false alarms and short outages separately. |
| NFR-03 | Throughput and scaling | At the 100-monitor baseline, sustain scheduled demand without a growing backlog. Explore capacity up to 1,000 monitors. | Track checks per second, overdue jobs, queue delay by tier and resource use with 1, 2 and 4 workers. Record where backlog starts growing. |
| NFR-04 | Availability | Monitoring must continue when the browser closes or email delivery fails. | Disconnect the dashboard and disable the test mail provider for three check intervals. Verify scheduled results continue. |
| NFR-05 | Fault tolerance | A worker crash must not create a false outage. Mark overdue observations stale and resume checks after recovery. | Stop a worker mid-check. Verify another worker resumes processing or a gap is shown, and stale results cannot overwrite new ones. |
| NFR-06 | Consistency | Allow one active incident per monitor and one recorded outcome per run. Never count a replay as another failure. | Submit the same failed result concurrently twice. Verify one record and one streak increment. |
| NFR-07 | Durability | Committed configurations, results, incident history and pending notification records survive process restarts. | Restart the application and database with persistent storage. Compare IDs and pending notification state before and after. |
| NFR-08 | Resource limits and fairness | Enforce configured request rate and concurrency limits. Allow at most one active check per monitor. Older low-priority jobs must progress under sustainable load. | Slow all simulated endpoints. Inspect peak concurrency, request counts, overlaps and oldest waiting job in each tier. |
| NFR-09 | Data isolation | Only owners may read or change their resources. Restrict outbound checks to approved destinations, disable redirects and omit credentials and response bodies from stored results. | Test cross-account reads, writes and live streams. Verify an unapproved destination is rejected and a redirect is never followed. |
| NFR-10 | Observability | Trace each scheduled run through completion or recorded failure. Distinguish queue delay, HTTP duration and notification delay. | Inspect a delayed run by ID and reconcile timestamps against dashboard metrics. |
| NFR-11 | Efficiency | Aim for 30–50% fewer checks on a stable-heavy workload while meeting NFR-01 and NFR-02. Report regressions in other tiers. | Compare adaptive and priority modes with identical workloads. Calculate 100 × (priority checks − adaptive checks) / priority checks. |

### Measurement conventions

- Queue delay = actual start minus scheduled time. Request duration = finish minus actual start. Notification delay = recorded delivery minus incident transition.
- For successful responses, compute p50, p95 and p99 from sorted durations using nearest rank, rounding the percentile position up. Include degraded successes. Report timeouts and failures separately. Empty samples display “No data”.
- Check success rate = successful scheduled checks divided by completed scheduled checks. Coverage gaps are excluded and counted separately. Observed incident duration runs from first observed failure to confirmed resolution. Mark unresolved incidents as ongoing. Neither measure establishes exact time-based availability.
- In simulations, detection delay starts at injected outage onset and ends at incident commit. A missed outage has no detection latency. Report misses beside every latency summary.

## 3. Benchmark protocol

1. Start with 100 simulated endpoints, for example 5 critical, 35 standard and 60 low. Document hardware, worker count, request limits, simulator seed and duration.
2. Allow enough time for low-priority monitors to reach ten healthy checks. Report warm-up and steady-state measurements separately.
3. Compare fixed versus priority scheduling to study queue ordering. Compare priority versus adaptive scheduling to isolate interval changes. Keep timeouts, incident rules and injected outage timelines identical.
4. Inject sudden failures at different points in the check cycle. Include critical outages of at least 30 seconds and shorter failures. Report total injected, detected and missed events by tier. If no incidents are detected, mark detection latency unavailable.
5. Repeat at higher load. Record throughput, queue delays, CPU, memory, database writes and sampling gaps. Report the largest stable workload actually observed.

**Design trade-off** — Increasing a low-priority interval from 60 to 120 seconds saves requests but can hide a 40-second outage entirely. Request savings alone cannot establish success.

**Evidence to retain** — Record configuration, workload seed, sample counts, execution commands and actual results. Identify synthetic workloads explicitly. For each phase, report which acceptance tests ran and any failures in `PROGRESS.md`.

## 4. Deferred beyond the MVP

Team roles, billing, arbitrary public targets, authenticated endpoint checks, multiregion probes, AI analysis, dependency correlation and automated remediation.
