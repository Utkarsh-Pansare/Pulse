# Pulse — Current handoff

**Phase 05 of 12 complete.** The authenticated API reserves manual checks in PostgreSQL. The scheduler dispatches scheduled and manual runs through the BullMQ `checks` queue. Independent workers reuse `probeOnce`, and PostgreSQL applies each result at most once. All configured modes use fixed 5 s, 30 s, and 60 s intervals by tier for this phase.

## Working changes

- Created `backend/migrations/003_monitor_runs_and_results.sql`, `backend/src/queues/index.ts`, `backend/src/scheduler.ts`, `backend/src/scheduling/dispatch.ts`, `backend/src/workers/check-worker.ts`, and `backend/src/modules/checks/{runs,apply,routes}.ts`.
- Created `backend/tests/unit/dispatch.test.ts` and `backend/tests/integration/{checks,pipeline}.test.ts`.
- Updated `backend/src/{app,server,config/env,scheduling/policy}.ts`, `backend/src/modules/monitors/{queries,routes}.ts`, `backend/tests/integration/database.test.ts`, `backend/package.json`, the root `package-lock.json`, `.env.example`, and this handoff.
- Added backend dependencies `bullmq` 6.9.4 for dispatch and workers and `ioredis` 6.2.0 for the owned Redis client. Added `dev:scheduler`, `dev:checks`, and `test:pipeline`. Extended `test:db` to run the checks API and persistence tests.
- Added `REDIS_URL`, `TEST_REDIS_URL`, `SCHEDULER_TICK_MS`, `CHECK_CONCURRENCY`, `CHECK_RATE_PER_SECOND`, `CHECK_LEASE_MS`, and `MANUAL_CHECK_LIMIT_PER_MINUTE` to `.env.example`. The pipeline uses Redis database 1 and a fresh queue prefix.
- Implemented `POST /api/v1/monitors/:id/checks` for manual requests, `GET /api/v1/monitors/:id/checks` for filtered history, and `GET /api/v1/monitors/:id/checks/:runId` for receipts and results.

Scheduled observations provisionally set health to Healthy, Degraded, or Suspected. Gaps preserve previous health and indicate stale coverage. Manual observations leave scheduled state intact. Incident and streak transitions remain assigned to Phase 07.

## Verification

| Command | Actual result |
|---|---|
| `wsl.exe -d Ubuntu -- redis-cli INFO server` | Redis 8.0.5 |
| `wsl.exe -d Ubuntu -- redis-cli ping` | `PONG` |
| `wsl.exe -d Ubuntu -- redis-cli CONFIG GET maxmemory-policy` | `noeviction` |
| `npm.cmd ci` | Passed with zero reported vulnerabilities |
| `npm.cmd run typecheck --workspace backend` | Passed |
| `npm.cmd run build --workspace backend` | Passed |
| `npm.cmd test --workspace backend` | 159 passed |
| `npm.cmd test --workspace simulator` | 11 passed |
| `npm.cmd run test:db --workspace backend` | 16 passed on `pulse_test`, including the migration ledger |
| `npm.cmd run test:pipeline --workspace backend` | 6 passed in 72.53 s with Windows Node, Redis database 1, `pulse_test`, and an isolated loopback simulator |
| `npm.cmd run db:migrate --workspace backend` | Applied `003_monitor_runs_and_results.sql` on `pulse_dev` after verification |
| `npm.cmd run db:migrate --workspace backend` again | `No pending migrations.` |

The application Redis client received `PONG`. The pipeline persisted one scheduled healthy result and one manual timeout with the manual schedule intact. It passed duplicate delivery, replay, per-worker concurrency and shared rate checks, pause during a live probe, shutdown, failed enqueue, lost job, lease recovery, stale result rejection, and coverage gap checks. Database tests covered ownership, limits, history, interruption, and rollback.

Windows DNS returned `ENOTFOUND` for the Neon test endpoint. Verification used an IPv4 DNS fallback scoped to the test processes for that endpoint, retaining the hostname and TLS verification. A temporary foreground WSL keepalive preserved Windows loopback connectivity during the pipeline. The test workers, simulator, and keepalive exited, fixtures were deleted, and a Redis scan found zero Phase 05 test queue keys. The workspace lacked Git metadata, so review used the changed files and the phase path list.

**Next assignment** — Phase 06 when assigned. Use the fixed Phase 05 behavior as the baseline. No outstanding Phase 05 verification blockers.
