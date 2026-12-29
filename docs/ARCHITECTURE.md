# Pulse — System architecture

**Repository path** `docs/ARCHITECTURE.md` · MVP · 28 December 2026

Use this document for component boundaries and execution order. `PROJECT.md` defines scope. `REQUIREMENTS.md` owns timings, rules and acceptance criteria. Implement only the assigned phase. Names below describe logical fields and operations. The database and API documents will define exact contracts.

## 1. Runtime layout

One TypeScript backend, one PostgreSQL database and one Redis instance per environment. Run the same backend codebase with separate entry points for HTTP, scheduling and workers. Keep result processing and incident transitions as ordinary functions in the monitoring worker.

```mermaid
flowchart TD
    UI[React dashboard] -->|REST and SSE| API[Express API]
    API --> DB[(PostgreSQL)]
    S[Scheduler] -->|Claim and reconcile| DB
    S -->|Dispatch| Q[(Redis and BullMQ)]
    Q --> W[Check workers]
    Q --> E[Email worker]
    W -->|GET| T[Approved endpoint or simulator]
    W -->|Commit observation| DB
    E --> DB
    E --> M[Mail provider or local test inbox]
```

| Component | Owns |
|---|---|
| React | Owner dashboard, forms, timelines and charts. Fetch snapshots through REST and refresh on SSE events. |
| Express | JWT verification, ownership checks, validation, monitor configuration, manual requests, analytics and SSE. |
| Scheduler | One active process. Recover abandoned work, select due checks, reserve runs and dispatch pending checks and alerts. |
| Check workers | Bounded HTTP execution, result classification, state transitions and transactional writes. Scale by worker count. |
| Email worker | Deliver pending notifications independently, record outcomes and retry transient delivery failures. |
| PostgreSQL | Authoritative monitor state, outstanding runs, results, incident history and notification delivery state. |
| Redis | BullMQ queues and transient coordination. Queue loss must be recoverable from PostgreSQL. |
| Simulator | Local-only, deterministic fault scenarios with an independent event timeline. |

Use two queues, `checks` and `notifications`. Jobs carry stable run or notification IDs. Load current data from PostgreSQL. Keep endpoint URLs, credentials and email content out of queue payloads.

## 2. Monitor commands

- Authenticate each request and scope every resource lookup to its owner, including nested history and event streams. Validate approved endpoints on creation and again before connecting. Enforce the destination policy at connection time, disable redirects and restrict simulator access to the local test environment.
- Create an active monitor in Unknown state. Stagger its first due time within one normal interval. Return after committing the configuration.
- Serialize commands and result application using the same monitor row lock. Increment a configuration revision on edits, pause, resume and archive. Invalidate queued work from older revisions. Preserve a running reservation until the request finishes or its recovery window expires.
- Pause prevents new checks. Resume resets streaks, retains any open incident and schedules a fresh observation. Reject archive with an open incident. A URL change requires a new monitor.
- A manual request must pass ownership, rate and active-state checks. Reserve the same execution slot as scheduled work. Reject a busy monitor. Persist the manual result separately by run type. Leave scheduled counters, status, next due time, alerts and analytics unchanged.

## 3. Dispatch and recovery

Use one durable pending or running slot per monitor. A run has a stable ID, type, monitor revision, due time, execution token and expiry. The database document can represent this slot on the monitor row. Use the run ID as the unique result key.

1. The scheduler selects a bounded batch of active, due monitors with free slots. Lock selected rows in a short transaction. Reserve each slot once and commit before contacting Redis.
2. Enqueue the reserved IDs. Use a deterministic job ID per dispatch attempt. If enqueue fails or the scheduler stops after commit, the next sweep finds undispatched or overdue pending slots. Retry with the same run identity.
3. Once the queue admits a job under its shared rate limit, a worker claims a pending slot atomically, checks its revision and active state, and assigns a fresh execution token and expiry. A duplicate delivery without a valid claim exits without making a request.
4. Enforce the shared request budget and bounded parallelism across workers. For the MVP use one scheduler dispatch budget, a bounded queue backlog and configured worker concurrency whose sum fits the deployment cap. Enforce the start-rate limit across the checks queue, including manual and confirmation checks.
5. Release database locks before network I/O. Apply a two-second request deadline. Choose a lease longer than the deadline plus persistence margin. Abort execution on loss of ownership. Never start a second check while a valid reservation is running.
6. On expiry, reclaim abandoned work with a fresh token and the original run ID if still timely. Otherwise record a gap, release the slot and schedule the next eligible observation. A late worker cannot commit with an old token. Invalidate expired attempts before redispatch. Retry a manual check only while its original reservation remains valid, otherwise record it as interrupted without changing the schedule. Do not replay every missed interval.
7. Acknowledge the queue job only after durable completion or a verified obsolete delivery. Treat transient infrastructure failures separately from failed endpoint observations. Bound retries and expose exhausted work as gaps.

A lease protects state writes through token checks. A process interruption can still cause a repeated outbound GET during recovery. Restrict probes to read-only endpoints and test duplicate deliveries. Guarantee a single applied observation per run.

## 4. Scheduling policy

Use a pure function for next due time. Inputs include mode, priority, prior streaks, incident state, observation outcome, actual start and finish. Keep the interval table in one implementation location matching FR-04.

| Policy | Ordering of due work | Interval |
|---|---|---|
| Fixed | Earliest due first | Normal by tier |
| Priority | Criticality with aging | Normal by tier |
| Adaptive | Same ordering as priority | Normal or stable by tier |

- For priority ordering, promote a waiting job one tier per configurable aging period, capped at critical. Break ties by oldest due time then monitor ID. Keep the ready backlog small so new critical jobs can compete promptly.
- All modes schedule the first failure confirmation from check completion. Otherwise calculate from actual start. During an incident, including recovery, use normal intervals. Skip obsolete due times after disruption.
- Only adaptive mode extends intervals after ten consecutive healthy observations. Degraded responses count as available and reset the stability streak. Restart the stability streak at zero after resolution.
- Record lateness by tier. Do not silently discard low-priority work when capacity runs out.

## 5. Observation and incident transaction

Measure receipt of final response headers. Release the body without storing it. Classify outcomes using FR-03. An endpoint timeout is a completed failed observation. A lost worker is missing evidence.

For each scheduled completion, use one transaction on one database connection.

1. Lock the monitor. Verify run ID, current revision, token and active state. Release stale work only when the slot still belongs to this token. Never clear a newer reservation.
2. Insert the result once. A duplicate cannot advance counters or generate events.
3. Compute the transition below. Persist current health, streaks, incident history and next due time. Release the completed slot.
4. For an opening or resolution with email enabled, insert a pending notification unique to the incident and transition.
5. Commit before publishing any live update or acknowledging the job. Roll back all writes on failure.

| Prior state | Observation | New state and effect |
|---|---|---|
| Unknown, Healthy or Degraded | Failure | Suspected, schedule confirmation |
| No open incident | Success | Healthy or Degraded, clear suspicion |
| Suspected | Failure | Down, open one incident |
| Down | Failure | Remain Down, retain incident |
| Down | Success | Recovering, record first recovery success |
| Recovering | Failure | Down under the same incident, reset recovery streak |
| Recovering | Success | Resolve once, return to Healthy or Degraded |

Enforce at most one open incident per monitor in PostgreSQL. Maintain separate healthy and recovery counters so a slow successful response can confirm recovery without qualifying for a longer interval.

## 6. Delivery and dashboard

**Email.** The scheduler also dispatches due pending notification records. Claim delivery attempts atomically and reclaim expired claims. Retry transient errors with bounded backoff. Persist final delivery or failure. Use the notification ID as a provider idempotency key where supported. An ambiguous provider response may cause duplicate delivery. Never reopen an incident because email failed.

**Live updates.** Serve REST and SSE through the same origin. Use an HttpOnly JWT cookie for both, secure in production, with same-site and origin checks on state changes. For the MVP, use one API process with a shared periodic query for changed monitor summaries among connected owners. Send owner-scoped invalidations after observing committed changes. The browser refetches the affected data. Refresh on reconnect and periodically reconcile missed events. Close streams on sign-out or authentication expiry. Avoid a separate event broker.

**Analytics.** Start with indexed PostgreSQL queries scoped by owner, monitor and time window. Exclude manual runs and coverage gaps from check success. Report stale periods and timeout counts separately. Add aggregates only after measuring a query bottleneck. Never average precomputed percentiles.

## 7. Deployment and verification

Run the API, scheduler and workers natively on Windows. Use separate Neon projects pulse-dev and pulse-test with separate credentials, isolated data and direct TLS connections. Phase 05 adds Redis inside WSL2. Keep test queues isolated. Use local mail capture in Phase 08. No local Docker dependency.

Stop polling and workers after development. Use short controlled test windows and check compute, storage and transfer usage before scaling up. Record database region and cold starts separately from steady-state latency. Reserve container verification for CI or remote Linux in Phase 12. Deploy the same processes on a single EC2 host behind Nginx with HTTPS and SSE buffering disabled. Keep database and Redis private. One host, one scheduler and one database remain failure points. Defer multi-host failover.

| Injected condition | Required observation |
|---|---|
| Scheduler stops after reserving a run | Restart dispatches the pending run or records an overdue gap |
| Redis unavailable or queue cleared | Durable pending work is reconciled after recovery |
| Worker stops after commit before acknowledgement | Redelivery leaves one result and one state transition |
| Pause during a slow check | Old result cannot change current health or raise an alert |
| Repeated failure during recovery | Original incident stays open without a second opening alert |
| Email provider offline | Checks continue and notification retries remain visible |
| Browser reconnects | Fresh owner-scoped snapshot restores the dashboard |

Run the benchmark protocol in `REQUIREMENTS.md` against controlled simulator targets only. Record commands, observed outcomes and unresolved risks in the phase handoff.
