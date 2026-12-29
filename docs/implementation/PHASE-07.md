# Phase 07 of 12 — Incident lifecycle and history

**Exit condition** — Two qualifying failures open one incident. A failed recovery retains that incident. Two qualifying successes resolve it. The owner can inspect the timeline. Each enabled opening or resolution has exactly one pending notification record. Stop before delivery.

## Inputs

Read AGENTS.md and the local PROGRESS.md. Inspect the actual Phase 06 apply transaction, policy inputs, auth guard, monitor transitions and test scripts. Consult FR-05/06 in docs/REQUIREMENTS.md, sections 2–4 of docs/DATABASE.md for incident tables, indexes and transactions, and docs/API.md sections 1 and 4. Reported baseline is 175 backend offline, 20 database, 11 simulator and 7 pipeline tests.

## Exact paths

| Create | Purpose |
|---|---|
| `backend/migrations/004_incidents_and_notifications.sql` | incidents, incident_events, notifications and their indexes |
| `backend/src/modules/incidents/transition.ts` | Pure deterministic transition function, no SQL or clock reads |
| `backend/src/modules/incidents/queries.ts` | Persist transitions on the existing client and read owner-scoped timelines |
| `backend/src/modules/incidents/routes.ts` | Two authenticated GET endpoints |
| `backend/tests/unit/incident-transition.test.ts` | Table-driven state tests |
| `backend/tests/integration/incidents.test.ts` | Atomic writes, constraints, replay, archive guard and API ownership |

Modify `backend/src/modules/checks/apply.ts`, `backend/src/modules/monitors/queries.ts`, `backend/src/app.ts`, `backend/tests/integration/pipeline.test.ts` and `PROGRESS.md`. Only as needed, adjust `backend/src/scheduling/policy.ts`, `backend/src/modules/monitors/routes.ts`, `backend/src/middleware/error.ts`, `backend/tests/unit/policy.test.ts`, `backend/tests/integration/database.test.ts`, `backend/tests/integration/checks.test.ts`, `backend/tests/integration/monitors.test.ts` and `backend/package.json` for test selection. Preserve existing coverage, including prior fixture cleanup in foreign-key order.

## Shared contracts

No new dependencies, environment keys, Redis queues or job payloads. Use the existing guarded pulse_test pool, isolated Redis DB 1 and test prefix. Keep previous migrations unchanged. Use the full notification schema now so Phase 08 can claim records directly.

- Enforce one unresolved incident per monitor with a partial unique index, one event per run_id and one notification per (incident_id, event_type). Include every FK, allowed value, timestamp ordering and state-dependent nullability rule in DATABASE.md. Use explicit null checks.
- GET /api/v1/incidents — owner only, optional monitorId and OPEN or RESOLVED state, page and limit. Sort confirmedAt then id descending. Return data and meta per API.md. Include open incidents on paused monitors and history for archived monitors.
- GET /api/v1/incidents/:id — same owner restriction. Return the Incident plus events ordered by occurredAt then id ascending. Return 404 for missing or foreign IDs. Reject malformed UUIDs and query fields. Keep RECOVERING incidents OPEN. Never expose notification internals or other owners' records.

## Implementation sequence

1. Replace provisional Phase 06 failure handling with a single pure decision based on current monitor health, active incident, scheduled outcome and supplied timestamps. A success is HEALTHY or DEGRADED. Only HEALTHY can increase the scheduling stability streak.

| Current condition | Observation | Result and event |
|---|---|---|
| No open incident or suspicion | Failure | SUSPECTED, retain first failure time, request one confirmation |
| SUSPECTED | Success | Clear suspicion and return observed health, no event |
| SUSPECTED | Failure | DOWN, create incident and OPENED using confirming failure cause |
| DOWN | Failure | Same incident, no event |
| DOWN | Success | RECOVERING, set recovery_started_at and append RECOVERING |
| RECOVERING | Failure | DOWN, clear recovery_started_at and append RECOVERY_FAILED |
| RECOVERING | Success | Resolve, retain recovery start, append RESOLVED and return observed health |
| No incident or suspicion | Success | Return observed health, no event |

2. Lock monitor then slot. Preserve revision, run ID, lease and token checks. With that same client read the current open incident and insert the result once. Apply transition, event and optional pending notification, update health, timestamps, streak and schedule, then release the matching slot. Commit before job acknowledgement. No network I/O inside this transaction. Never invent an incident from a manual run, duplicate, stale result, GAP or worker failure. Keep the original first failure time through failed recoveries. Do not backfill incidents from historical rows.
3. Use the existing policy to schedule confirmation from the first failure's finish. Repeated failures and recovery use normal intervals from actual start. Reset stability on resolution. Preserve the critical t=6 finish → t=8 confirmation → t=13 next due example. Keep a single source of truth for intervals.
4. At OPENED and RESOLVED only, read the current notifications_enabled flag under lock. If enabled insert one PENDING row with attempts 0 and next_attempt_at due now. Disabled email does not suppress incident history. Do not send messages.
5. Under the same monitor lock block archiving an unresolved incident with 409 OPEN_INCIDENT, including while paused. Pausing alone never resolves anything. On resume with an open incident return to DOWN, clear any unconfirmed recovery and require two fresh successes. Never fabricate a check event for pause or resume. Without an open incident reset suspicion and resume UNKNOWN.
6. Register the two routes using existing validation, pagination and error helpers. Update the phase handoff with any explicit assumptions.

## Out of Scope

No email delivery, notification list endpoint, SSE, new worker, analytics, manual incident actions, frontend, benchmarks or Phase 08. No global database resets, Redis flushes, external probes or credentials in output.

## Done

Use deterministic fixtures for branch coverage. Keep one short real pipeline case with the controlled simulator. Use the existing fixture clock or advance only owned fixture due times for fast execution.

- Failure then success yields no incident. Failure, failure, failure, success, failure, success, success yields one resolved incident, exactly five events in order (OPENED, RECOVERING, RECOVERY_FAILED, RECOVERING, RESOLVED) and two pending rows with email enabled. Repeat with notifications disabled and verify zero rows.
- Verify degraded recovery, pause/resume, archive rejection, opening a later incident, cross-owner isolation, list filters and chronological detail. Replay the confirming completion concurrently and verify uniqueness. Test a manual timeout and a GAP between scheduled observations.
- Force a failure after result insertion inside the transaction using test-only instrumentation. Verify rollback leaves no partial transition, alert, counter or slot release. Retry successfully once. Do not add a production failure switch.
- Verify migration 004 on pulse_test before any dependent suite. Clean up only owned fixtures in dependency order, including notifications and events before incidents or results. Keep normal Neon DNS. Use a temporary WSL keepalive only if needed and close it afterwards.

Run in PowerShell from the root.

```powershell
wsl.exe -d Ubuntu -- redis-cli ping
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd test --workspace backend
npm.cmd test --workspace simulator
npm.cmd run test:db --workspace backend
npm.cmd run test:pipeline --workspace backend
```

Require PONG, passing tests and no remaining test queue keys. After tests pass, run `npm.cmd run db:migrate --workspace backend` twice against pulse_dev. Expect 004 applied once then no pending migrations. No automated fixtures in development.

## Handoff

Review the diff. Record paths, actual suite counts, migration status on both targets, timeline and notification counts, cleanup and blockers in PROGRESS.md. Report partial completion if any required verification is missing. Stop. Phase 08 owns email delivery, notification listing and SSE.
