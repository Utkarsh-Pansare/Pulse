# Pulse — Adaptive API Monitoring and Incident Detection

Pulse is a self-hosted web application for developers who maintain several HTTP services. A developer registers approved health endpoints, chooses their importance and receives an alert when Pulse confirms an outage. Monitoring continues after the browser closes.

## Product goal

A login outage needs quick detection. A weekly reporting endpoint can tolerate less frequent checks. When both compete for limited worker capacity, Pulse should spend fewer requests on stable, lower-priority endpoints while keeping critical checks on time.

The central experiment asks whether adaptive scheduling reduces work without hiding outages. Record detection delays, missed outages and resource use for each priority tier. A reduction in requests alone is insufficient evidence of improvement.

## Core workflow

1. An authenticated owner creates a monitor, chooses a priority and latency threshold, and previews its check interval.
2. The scheduler dispatches due checks. Workers issue bounded GET requests and record observations independently of the dashboard.
3. Two consecutive failures open one incident. Two consecutive successful checks resolve it. A slow but successful response is degraded and still counts toward recovery.
4. The owner sees live status, incident history and notification delivery state. Missing observations appear as gaps in coverage.
5. A local simulator replays the same failures under different scheduling policies so the developer can compare results.

## MVP boundaries

| Area | What ships |
|---|---|
| Accounts and monitors | Individual accounts, owner-only access, configurable limits, create, edit, pause, resume, archive and manual checks |
| Monitoring | One monitoring location, operator-approved read-only endpoints, bounded concurrency, timeouts and explicit failure categories |
| Scheduling | Fixed intervals, priority ordering with aging, and adaptive intervals based on health and criticality |
| Incidents and alerts | Suspected failure, confirmation, recovery, deduplicated incident transitions, dashboard updates and asynchronous email |
| Dashboard | Overview, monitor details, incidents, notifications and settings. Show check success, latency percentiles, coverage gaps and incident times |
| Validation | Controlled failure simulator, automated tests and repeatable comparisons of all three policies |

## Technical direction

Use a single repository and a modular Node.js backend. Run the API, scheduler and workers as separate processes sharing the same modules. Scale worker counts without duplicating business logic.

| Responsibility | Choice |
|---|---|
| Web client | TypeScript, React, Vite, Tailwind CSS and Recharts |
| HTTP and live updates | Express, REST under `/api/v1`, JWT authentication and Server-Sent Events |
| Durable state | Neon PostgreSQL in separate development and test projects, parameterized SQL via `pg` and versioned SQL migrations |
| Background work | BullMQ backed by Redis for monitoring and notification jobs |
| Verification | Vitest, Supertest, a controlled simulator and a TypeScript benchmark harness |
| Delivery | npm workspaces and a browser-only Cloudflare Pages demo. See the [deployment guide](DEPLOYMENT.md) |

The full stack runs locally with Node.js, separate Neon databases, local Redis and optional SMTP capture. Offline unit checks run without those services. The public demo uses an independent browser-only build.

## Correctness rules

- PostgreSQL owns monitor configuration, results, incidents and pending notification records. Recover scheduling from durable state after interruptions.
- Identify each scheduled check by a stable run ID. A replay must never increment a failure streak twice or duplicate an incident. Prevent overlapping checks for a monitor.
- Commit the result, current state, incident transitions, pending alerts and next schedule together. Publish updates after commit. Keep email delivery outside this transaction.
- A worker crash is a monitoring gap. Never turn it into an endpoint failure. Reject stale results that would overwrite newer state.
- Enforce ownership on reads, writes and event streams. Restrict outbound destinations and disable redirects. Keep credentials and response bodies out of check records.
- Show check success separately from time-based availability. Label estimates and unknown periods explicitly.

## Evidence and release criteria

The following figures are experimental targets. Publish measured results with the workload, hardware, worker count, duration and limitations.

- Start with 100 simulated monitors and explore capacity up to 1,000. Compare fixed, priority and adaptive policies under identical injected outages and resource limits.
- Aim for p95 incident detection below 15 seconds for detected critical outages lasting at least 30 seconds. Measure from injected onset to incident commit. Report every miss separately and aim for zero missed sustained critical outages.
- Test whether adaptive scheduling uses 30–50% fewer checks than priority scheduling on a workload dominated by stable endpoints. Report slower detection or missed short outages in every tier.

The MVP is ready to demonstrate when a fresh checkout can run locally from documented commands, an owner can reproduce an outage and recovery end to end, retry and isolation tests pass, and another developer can reproduce the benchmark. Document deployment and any unmet targets honestly.

## Deferred work

Leave team roles, billing, arbitrary public URLs, authenticated probes, multiple regions, dependency correlation, automatic remediation and AI features for later.
