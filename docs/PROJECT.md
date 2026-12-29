# Pulse — Adaptive API Monitoring and Incident Detection

**Repository path** `docs/PROJECT.md` · **Stage** Pre-implementation · **Scope** One-month MVP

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
| Dashboard | Overview, monitors, monitor details, incidents and settings. Show latency percentiles, check success, observed incident duration and coverage gaps |
| Validation | Controlled failure simulator, automated tests and repeatable comparisons of all three policies |

Keep the UI small. Use tables, status labels and a latency chart. Support the full create-to-recovery workflow before adding visual polish.

## Technical direction

Use a single repository and a modular Node.js backend. Run the API, scheduler and workers as separate processes sharing the same modules. Scale worker counts without duplicating business logic.

| Responsibility | Choice |
|---|---|
| Web client | TypeScript, React, Vite, Tailwind CSS and Recharts |
| HTTP and live updates | Express, REST under `/api/v1`, JWT authentication and Server-Sent Events |
| Durable state | Neon PostgreSQL in separate development and test projects, parameterized SQL via `pg` and versioned SQL migrations |
| Background work | BullMQ backed by native Redis in WSL2 from Phase 05 for monitoring and notification jobs |
| Verification | Vitest, Supertest, controlled simulator and k6 |
| Delivery | npm, deployment-only Docker Compose, OpenAPI documentation, GitHub Actions, Nginx and a single AWS EC2 deployment target |

Introduce dependencies only when the assigned phase uses them. Run Node and React on Windows without Docker Desktop. Database work needs internet access and two Neon projects. Offline health and unit checks need neither database. Keep email local during development. Container builds and deployment checks belong to Phase 12 on CI or a remote host.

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

Leave team roles, billing, arbitrary public URLs, authenticated probes, multiple regions, dependency correlation, automatic remediation and AI features for later. Avoid microservices, Kafka, Kubernetes and a separate time-series store in the MVP.

## Instructions for Codex sessions

This overview defines product scope. It does not authorize implementation. Finish the foundational documents before application coding begins.

When implementation starts, read root `AGENTS.md`, `PROGRESS.md` and the assigned document under `docs/implementation/`. Follow the phase’s file list, shared contracts, exclusions and verification steps. Update progress with actual results and stop at the phase boundary.

Use `docs/REQUIREMENTS.md` for exact rules and tests, `docs/ARCHITECTURE.md` for execution flows, `docs/DATABASE.md` for persistence, `docs/API.md` for wire formats and `docs/STRUCTURE.md` for file placement. These are planned companion documents. Surface conflicting contracts before changing shared behavior.
