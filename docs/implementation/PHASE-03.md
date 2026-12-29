# Phase 03 of 12 — Monitor management

**Goal** — An authenticated owner can register approved health endpoints, list and edit their monitors, pause, resume and archive them. Save configuration only. This phase makes zero outbound probe requests.

## Start

Read AGENTS.md, the local PROGRESS.md and only the following sections as needed. Use docs/API.md sections 1 and 3, docs/DATABASE.md monitors and its indexes, docs/REQUIREMENTS.md FR-02 and FR-04 interval table, and docs/ARCHITECTURE.md monitor commands. Inspect existing app wiring, auth and error middleware, transaction helper, migration ledger and test scripts. Preserve Phase 02 conventions and the guarded Neon test pool.

The supplied handoff reports 45 offline and 7 database tests passing. Confirm actual local status. Keep JWT_SECRET private and never overwrite .env. Use isolated test credentials from the existing test harness. Do not introduce a signing-key fallback.

## Exact file scope

| Create | Responsibility |
|---|---|
| `backend/migrations/002_monitors.sql` | Monitors table, constraints and two planned indexes |
| `backend/src/modules/monitors/routes.ts` | Router, request validation, ownership and response mapping |
| `backend/src/modules/monitors/queries.ts` | Parameterized reads and transactional mutations |
| `backend/src/modules/monitors/target.ts` | Pure URL parsing, origin policy and approved target validation |
| `backend/src/scheduling/policy.ts` | Only normal intervals and initial due-time calculation. Phase 06 extends this file. |
| `backend/tests/unit/monitors.test.ts` | Offline configuration, URL, request and timing cases |
| `backend/tests/integration/monitors.test.ts` | Two-account Supertest flows, constraints and concurrency on pulse_test |

Modify only as needed: `backend/src/app.ts`, `backend/src/server.ts`, `backend/src/config/env.ts`, `backend/src/middleware/error.ts`, `backend/package.json`, `.env.example`, `backend/tests/integration/database.test.ts` and root `PROGRESS.md`. Extend the prior migration test if it assumed exactly one migration. Preserve its checks for 001_users.sql. Reuse existing dependencies. No lockfile changes expected.

## Configuration and shared contracts

Add these keys to .env.example. Parse once and inject into the router. No private .env edits.

```dotenv
MONITOR_LIMIT=100
ALLOWED_MONITOR_ORIGINS=
SIMULATOR_ORIGIN=
```

- MONITOR_LIMIT is a positive integer per owner. Active and paused monitors consume quota. Archived monitors do not.
- ALLOWED_MONITOR_ORIGINS is a comma-separated set of operator-approved absolute HTTP(S) origins. Empty permits no regular targets. Reject invalid configured entries at startup. Use URL parsing and exact normalized origin equality including protocol and port. Do not match suffixes or substrings. Reject user information, fragments, unsupported schemes and private or local literal destinations. Regular origins must use approved public DNS names. Use synthetic allowlisted names in tests without contacting them.
- SIMULATOR_ORIGIN is an optional exact local loopback origin for development and tests only. Reject a configured simulator in production. Never accept a target from client-supplied policy settings. Name resolution, connection-time destination enforcement and disabled redirects are required before Phase 04 sends any probe.
- Return 400 VALIDATION_ERROR for malformed input, 403 TARGET_NOT_ALLOWED for well-formed disallowed targets, 401 for an invalid session and 404 for missing or foreign resources. Reuse the existing error envelope, Origin guard on writes and strict body handling.

## Implementation sequence

1. Create only the monitors table exactly as specified in DATABASE.md. Include the owner FK, revision, status/health checks, timing and streak fields, threshold bounds, active-only due-time constraint, owner listing index and partial active-due index. No edits to 001. No run, result or incident references in SQL.
2. Mount the following five methods under /api/v1. Derive owner ID from verified authentication, scope every query by owner and return the exact camelCase Monitor representation from API.md. Reject unknown body and query keys. No owner, health or scheduling internals accepted from clients.

| Method and path | Contract |
|---|---|
| POST /monitors | Require name, url, priority and latencyThresholdMs. Default schedulingMode to ADAPTIVE and notificationsEnabled to true. Return 201. |
| GET /monitors | Return 200 with data and meta. Support page, limit, status, health and priority. Exclude archived by default. Sort updated_at DESC, id DESC. Fetch limit + 1 for hasNext. |
| GET /monitors/:id | Return 200 for any owned lifecycle state, including archived. Validate UUID first. |
| PATCH /monitors/:id | Require at least one of name, priority, schedulingMode, latencyThresholdMs or notificationsEnabled. Reject URL changes. Return 200. |
| PATCH /monitors/:id/status | Accept only status. Return 200 for a valid transition or identical status. Never hard-delete. |

3. Enforce trimmed names of 1–100 characters, integer thresholds 1–1999 ms, real booleans and exact uppercase enums. On creation lock the owner row, count non-archived monitors and insert within the same transaction. At capacity return 409 MONITOR_LIMIT. Start ACTIVE, UNKNOWN, revision 1. Stagger nextCheckAt within the normal interval (CRITICAL 5 s, STANDARD 30 s, LOW 60 s). Use controllable time and randomness in tests.
4. For edits and transitions lock the owned monitor row. Update updated_at and increment revision once per actual change. A repeated status leaves revision unchanged. Reject edits to archived monitors and attempts to reactivate them with 409 INVALID_TRANSITION. Allow pause or archive from ACTIVE, resume or archive from PAUSED. Clear the due time when inactive. Resume resets streaks and unconfirmed suspicion, restores UNKNOWN and assigns a fresh due time. Recompute the active due time on scheduling changes. Preserve history.
5. Derive isStale from the current due time plus the two-second deadline for active monitors. Inactive monitors return false. No synthetic observations or health transitions. Record the follow-ups for Phase 05 (slot invalidation, gaps and in-flight deadlines) and Phase 07 (open-incident archive guard and resume behavior). Do not query nonexistent tables.

## Out of Scope

No HTTP probes, simulator implementation, manual checks, check history, queue infrastructure, Redis, Docker, background timers, adaptive scheduling logic, incidents, analytics, SSE, frontend or new account features. No public deployment. Do not rewrite existing contracts or start Phase 04.

## Done

Run from the root in PowerShell. Use a guarded pulse_test connection for all automated database checks. Apply pending test migrations once before any dependent suite, with no race across suites.

```powershell
npm run typecheck --workspace backend
npm run build --workspace backend
npm test --workspace backend
npm run test:db --workspace backend
```

- Retain prior auth, health and database coverage. Verify migration reruns leave one ledger entry per file. Check the new DB constraints and indexes. Use unique fixture users and delete only owned fixture monitors before removing users.
- Exercise allowed and blocked origins, the local simulator exception, invalid URLs, missing authentication, invalid write Origin, unknown fields, malformed IDs and threshold boundaries. No external HTTP calls.
- Test cross-account list, read, edit and status isolation. Confirm pagination, filtering, default archive exclusion, no-op revision behavior, pause/resume timing and immutable archive.
- At a limit of one, concurrently submit two valid creates for the same owner. Expect one 201, one 409 and exactly one stored row. Pausing must retain quota. Archiving must release it.
- After tests pass, apply the existing development migration command twice. This is the only development database change. No automated fixtures in development.

```powershell
npm run db:migrate --workspace backend
npm run db:migrate --workspace backend
```

Expect 002_monitors.sql applied once on a Phase 02 database and no pending changes on rerun. Do not bypass guards or print credentials if a command fails.

## Handoff

Update PROGRESS.md with actual paths, route count, migration status per database, new environment key names, test totals, failed or unrun checks and the deferred Phase 05/07 guards. Mention that an empty allowlist denies monitor creation until an approved origin is configured. Stop. Phase 04 needs its own brief.
