# Phase 05 of 12 — Fixed scheduling, BullMQ and persisted checks

**Exit condition** — The authenticated API accepts a manual check, a scheduler dispatches due monitors, and a separate worker executes Phase 04's probeOnce against the local simulator. Each run produces at most one stored observation. Demonstrate replay and recovery in an isolated test.

## Inputs and preflight

Read AGENTS.md, local PROGRESS.md and the following sections only as needed. Use DATABASE.md for monitor_runs, check_results, indexes and transaction rules, ARCHITECTURE.md for dispatch and recovery, API.md section 3 and STRUCTURE.md for worker entry points. Inspect the actual probe signature and existing target, auth, policy and Neon pool helpers. Preserve all previous tests. Reported baseline is 153 backend offline, 13 database and 11 simulator tests.

Windows runs Node. Ubuntu WSL2 runs Redis. No Docker. Check Redis version, PING and maxmemory-policy (expect noeviction). Confirm Windows connectivity with an actual Redis PING through the app client. Do not install system software or change network bindings, Redis policies or the user's private .env. If unavailable, run independent checks and report the blocked integration cases.

## Exact paths

| Create | Purpose |
|---|---|
| `backend/migrations/003_monitor_runs_and_results.sql` | Only monitor_runs and check_results plus their specified indexes and constraints |
| `backend/src/queues/index.ts` | Redis connections, BullMQ checks queue, typed payload and close helpers |
| `backend/src/scheduler.ts` | Single scheduler entry point, nonoverlapping ticks and shutdown |
| `backend/src/scheduling/dispatch.ts` | Bounded due selection, reservation, dispatch and reconciliation |
| `backend/src/workers/check-worker.ts` | Claim, probeOnce, complete and shut down |
| `backend/src/modules/checks/runs.ts` | Transactional slot operations and recovery |
| `backend/src/modules/checks/apply.ts` | Transactional result application for scheduled and manual checks |
| `backend/src/modules/checks/routes.ts` | Three authenticated routes and owner-scoped reads |
| `backend/tests/unit/dispatch.test.ts` | Clock, queue failure and duplicate cases |
| `backend/tests/integration/checks.test.ts` | PostgreSQL, API, ownership and race tests |
| `backend/tests/integration/pipeline.test.ts` | Isolated Redis, pulse_test and real loopback simulator |

Modify only as needed: `backend/package.json`, `package-lock.json`, `.env.example`, `backend/src/config/env.ts`, `backend/src/app.ts`, `backend/src/server.ts`, `backend/src/modules/monitors/queries.ts`, `backend/src/modules/monitors/routes.ts`, `backend/src/scheduling/policy.ts`, `backend/src/middleware/error.ts`, `backend/tests/integration/database.test.ts`, `backend/tests/integration/monitors.test.ts` and `PROGRESS.md`. Never edit applied migrations. Prefer bullmq and its supported connection options. Add ioredis directly only if importing it.

## Shared configuration

Add safe defaults to .env.example. Consume Redis settings only where required. Preserve Phase 04 simulator and Neon settings.

```dotenv
REDIS_URL=redis://127.0.0.1:6379/0
TEST_REDIS_URL=redis://127.0.0.1:6379/1
SCHEDULER_TICK_MS=500
CHECK_CONCURRENCY=10
CHECK_RATE_PER_SECOND=50
CHECK_LEASE_MS=10000
MANUAL_CHECK_LIMIT_PER_MINUTE=10
```

Validate positive integer values. Lease must exceed the 2 s request deadline with room for persistence. For tests require a separate local Redis database 1, unique BullMQ prefix per test run and a guarded pulse_test pool. Never fall back to development connections or flush Redis. Clean up only this run's keys and fixtures. Limit test dispatch to fixture monitor IDs. No outbound requests outside the controlled loopback simulator.

## Implementation sequence

1. **Persistence.** Reuse the transaction helper. Lock the owned monitor before its slot. Recheck status and revision. One slot per monitor, stable run UUID, fresh execution token per claim. Incrementing revision cancels pending work and invalidates running work. Preserve interrupted manual receipts as GAP/INTERRUPTED. Keep a running reservation until completion or controlled expiry.
2. **HTTP.** Under /api/v1 implement POST /monitors/:id/checks, GET /monitors/:id/checks and GET /monitors/:id/checks/:runId exactly per API.md. Reserve manual work in PostgreSQL. Return 202 with Location and polling advice. Reject busy, inactive, over-limit and foreign requests. Use a small bounded per-account limiter for this single API process. Return completed results before checking pending slots. Support history filters, pagination and ranges.
3. **Scheduler.** Use normal intervals 5/30/60 seconds by tier as the fixed baseline for all modes for this phase. Preserve configured modes. Select active due monitors with no slot, earliest due first, using bounded batches and row locks. Include pending manual work even when its monitor is not due. Persist dispatch_attempt and dispatch_after before enqueue. Use queue checks, payload {runId}, job ID runId-attempt without colons. Cap queue backlog and completed/failed job retention. No Redis I/O under PostgreSQL locks.
4. **Worker.** Set configured concurrency and queue-wide start-rate limits. Atomically claim current pending work. Reject stale dispatch attempts and duplicate deliveries before probing. Release locks and reuse probeOnce with cancellation. Record valid failures as observations. A denied target, interrupted worker or missing observation cannot count as endpoint failure.
5. **Commit.** Lock monitor and slot, verify revision, token, status and lease. Insert the result once, update scheduled last_check_at and next_check_at from actual start, and release the matching slot in one transaction. Skip obsolete intervals. Manual runs leave scheduled state untouched. Do not classify one failed check as DOWN. Keep incident transitions for Phase 07 and document interim health behavior. Acknowledge only after commit or verified obsolete delivery.
6. **Recovery.** Sweep due pending slots after enqueue failure or Redis loss. Never reclaim a valid running lease. Reclaim an expired attempt with a new token if still timely, otherwise record one GAP and release. Reject late writes from stale workers. Avoid duplicate observations and bursts of catch-up jobs. Close owned timers, queues, clients and pools on shutdown.
7. Add dev:scheduler and dev:checks backend scripts. Add test:pipeline for the isolated end-to-end suite. Keep ordinary offline tests independent of Redis. No infinite background loops on import.

## Out of Scope

No adaptive intervals, priority aging, incident state machine, notifications, SSE, analytics, frontend, Docker, public targets, cloud provisioning or capacity benchmarks. No runtime work against real user monitors for automated checks. Do not begin Phase 06.

## Done

From the root in PowerShell, after installing dependencies and starting WSL Redis:

```powershell
wsl.exe -d Ubuntu -- redis-cli ping
wsl.exe -d Ubuntu -- redis-cli CONFIG GET maxmemory-policy
npm.cmd ci
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd test --workspace backend
npm.cmd test --workspace simulator
npm.cmd run test:db --workspace backend
npm.cmd run test:pipeline --workspace backend
```

Use an isolated simulator on a free loopback port, started and stopped by the pipeline suite. Keep the test short and deadlines bounded. Assert all of the following.

- A scheduled healthy check and a manual timeout complete through Redis. Poll the receipt, confirm one persisted result each and no manual schedule change.
- Race two workers on the same run. Replay delivery after commit. Verify only one applied result. A stale token cannot release a newer reservation.
- Pause during a slow check. Simulate a failed enqueue, an expired lease and a lost queue entry without disrupting shared Redis. Confirm recovery, no false endpoint outage and no overlapping valid claims.
- Test cross-owner access, limits, history filters and manual interruption. Verify no hanging processes or test artifacts.

After passing tests run `npm.cmd run db:migrate --workspace backend` twice against pulse_dev. Expect 003 applied once then no pending migrations. Never seed development from tests.

## Handoff

Record files, actual scripts, env keys only, migration status, measured test outcomes and known gaps in PROGRESS.md. If interrupted, record the first unfinished check and resume Phase 05. If complete, preserve the fixed baseline for Phase 06. Stop all processes started for verification.
