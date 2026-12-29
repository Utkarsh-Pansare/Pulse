# Pulse — Repository structure and conventions

**Repository path** `docs/STRUCTURE.md` · MVP · 28 December 2026

Paths are relative to the repository root, use forward slashes and are case-sensitive. This is a map of the intended repository. Create a file only when the assigned phase needs it. Do not scaffold the full tree or commit empty directories.

## 1. Repository ownership

Use one Git repository and npm workspaces. Add each workspace to the root package when it first has runnable code. Keep one root package-lock.json. Run commands from the repository root.

| Path | Responsibility |
|---|---|
| `AGENTS.md`, `PROGRESS.md` | Permanent Codex rules and short session handoff |
| `README.md` | Verified setup, run and demo instructions |
| `docs/PROJECT.md`, `docs/REQUIREMENTS.md` | Product scope, behavior and acceptance criteria |
| `docs/ARCHITECTURE.md`, `docs/DATABASE.md`, `docs/API.md` | Execution order, persistence and wire contracts |
| `docs/STRUCTURE.md` | Paths, process names, configuration and conventions |
| `docs/implementation/ROADMAP.md`, `docs/implementation/PHASE-NN.md` | Ordered plan and one task per session, using two-digit phase numbers |
| `package.json`, `package-lock.json`, `.gitignore`, `.env.example` | Workspace registration, dependency lock and local defaults |
| `backend/`, `frontend/`, `simulator/` | npm workspaces named backend, frontend and simulator |
| `docker-compose.yml` | Phase 12 only, container verification on CI or remote Linux |
| `deploy/nginx.conf`, `deploy/compose.prod.yml` | Production routing and Compose overrides |
| `.github/workflows/ci.yml` | Automated checks |
| `benchmarks/` | Controlled workload scripts and reproducible reports |

Each workspace owns its package.json, tsconfig.json, src/ and tests/ when needed. Keep build output in its ignored dist/. Put dependencies in the workspace that imports them. No extra workspace for configuration, types or UI components.

## 2. Backend

The paths in this section are relative to `backend/`. The API, scheduler and workers share one build and one deployment Dockerfile in Phase 12. Each process starts independently.

| Entry point | npm script in backend | Responsibility |
|---|---|---|
| `src/server.ts` | dev:api | Load API configuration, listen, close resources on shutdown |
| `src/scheduler.ts` | dev:scheduler | Reserve due checks, dispatch both queues and recover expired claims |
| `src/workers/check-worker.ts` | dev:checks | Consume checks and run bounded HTTP probes |
| `src/workers/email-worker.ts` | dev:email | Claim and deliver pending email notifications |
| `src/db/migrate.ts` | db:migrate | Apply pending SQL files and exit |

Use `src/app.ts` to construct Express without starting a server, cron loop or worker. Tests import the app factory. Put scheduler selection and reconciliation logic in `src/scheduling/dispatch.ts`. Keep the scheduler entry point limited to startup, ticking without overlapping ticks and shutdown.

### Shared files

| Path | Owns |
|---|---|
| `src/config/env.ts` | Parse and validate environment values for the selected process |
| `src/db/pool.ts` | PostgreSQL connection pool and transaction helper |
| `migrations/NNN_description.sql` | Ordered, forward-only migrations. Start at 001 |
| `src/middleware/auth.ts` | Session verification and authenticated owner identity |
| `src/middleware/error.ts` | Translate expected failures to the API error envelope |
| `src/queues/index.ts` | Redis connection options, queue names and job payload types. Create connections only when needed |
| `src/scheduling/policy.ts` | Pure interval calculation, priority ordering and aging |
| `src/modules/checks/probe.ts` | Destination checks, HTTP deadline and outcome classification |
| `src/modules/checks/runs.ts` | Reserve, claim, release and reclaim run slots |
| `src/modules/checks/apply.ts` | Own the single result transaction and call incident and scheduling functions |
| `src/modules/incidents/transition.ts` | Pure state transition and alert decisions |
| `src/modules/notifications/delivery.ts` | Claim, send, retry and finalize email |
| `src/modules/events/stream.ts` | Owner-scoped SSE connections, refresh events and cleanup |

### Route ownership

Each entry below is relative to `backend/src/`. Mount versioned routers once in app.ts. Keep a single handler file per module initially. Split out named operations only when they have independent behavior, tests or reuse.

| File | Public surface | Count |
|---|---|---:|
| `app.ts` | GET /health, outside the version prefix | 1 |
| `modules/auth/routes.ts` | /auth including /me and /password | 6 |
| `modules/monitors/routes.ts` | /monitors, /monitors/:id and /status under that ID | 5 |
| `modules/checks/routes.ts` | /monitors/:id/checks and /monitors/:id/checks/:runId | 3 |
| `modules/incidents/routes.ts` | /incidents and /incidents/:id | 2 |
| `modules/notifications/routes.ts` | /notifications | 1 |
| `modules/analytics/routes.ts` | /analytics/overview and /monitors/:id/analytics | 2 |
| `modules/events/stream.ts` | GET /events | 1 |

Use the exact 21 method/path pairs in `docs/API.md`. Only the simulator may expose fault controls. Keep OpenAPI output at `docs/openapi.yaml` when the documentation phase generates it.

### Dependency boundaries

- HTTP handlers validate inputs and authorize access. Workers never import HTTP handlers. Policies and incident transitions accept plain inputs and perform no network or database calls.
- Use parameterized SQL beside the owning operation. Pass the checked-out transaction client through related writes. Avoid generic repositories, base classes, dependency containers and wrappers around single library calls.
- Use BullMQ queue names `checks` and `notifications`. Payloads are `{ runId: string }` and `{ notificationId: string }`. Keep dispatch attempt numbers in deterministic job IDs. PostgreSQL owns business state.
- Database columns use snake_case. Map to camelCase at application boundaries. Use the existing uppercase enum values. Avoid duplicate constants for timeouts, scheduling intervals and incident thresholds.

## 3. Frontend, simulator and benchmarks

| Root-relative path | Responsibility |
|---|---|
| `frontend/src/main.tsx`, `frontend/src/App.tsx` | React bootstrap, session and routes |
| `frontend/src/pages/` | AuthPage.tsx, OverviewPage.tsx, MonitorsPage.tsx, MonitorDetailsPage.tsx, IncidentsPage.tsx and SettingsPage.tsx |
| `frontend/src/components/` | Reused display and form components only |
| `frontend/src/services/api.ts` | Relative /api/v1 requests, cookie sessions and error handling |
| `frontend/src/services/types.ts` | Client wire types matching API.md. No imports from backend source |
| `frontend/src/hooks/useEvents.ts` | One EventSource per signed-in dashboard, reconnection and cleanup |
| `frontend/vite.config.ts` | Proxy /api and /health to the local API. Preserve streaming |
| `simulator/src/server.ts`, `simulator/src/scenarios.ts` | Local mock routes and seeded failure timelines |
| `benchmarks/monitoring.js`, `benchmarks/api.js` | k6 workload entry points, outside the npm workspaces |
| `benchmarks/README.md`, `benchmarks/reports/` | Reproduction commands and small reviewed reports. Ignore raw runs |

Use PascalCase for React components, useCamelCase for hooks and kebab-case for other multiword files. Use camelCase functions and variables, PascalCase types and UPPER_SNAKE_CASE constants. Prefer direct imports. Briefly comment non-obvious decisions, especially locking and stale work.

## 4. Environment contract

Keep a single root `.env.example` with safe placeholders. Copy it to ignored `.env` for local use. Backend and simulator scripts load the root file explicitly when present. Supplied process variables take precedence. Use native processes on Windows. Docker Desktop is unnecessary. Phase 12 deployment uses separate secrets. Validate only what each process consumes. Do not expose backend configuration through Vite.

| Variable | Local example or default | Consumer |
|---|---|---|
| NODE_ENV | development, test or production | All Node processes |
| PORT | 3000 | API |
| APP_ORIGIN | http://localhost:5173 | API write-origin checks |
| DATABASE_URL | Direct TLS URL for pulse-dev / pulse_dev | Backend processes and migrations |
| TEST_DATABASE_URL | Direct TLS URL for pulse-test / pulse_test | Test migrations, integration tests and controlled benchmarks |
| REDIS_URL | redis://localhost:6379/0 | Scheduler and workers, native Redis in WSL2 from Phase 05 |
| TEST_REDIS_URL | redis://localhost:6379/1 | Isolated local queue tests from Phase 05 |
| JWT_SECRET | Required private value, blank in example | API only |
| JWT_TTL_SECONDS | 86400 | API |
| MONITOR_LIMIT | 100 per account | API |
| MANUAL_CHECK_LIMIT_PER_MINUTE | 10 per account | API |
| ALLOWED_MONITOR_ORIGINS | Empty by default. Comma-separated approved origins | API and check workers |
| SIMULATOR_ORIGIN | Unset unless explicitly enabled locally | API and check workers |
| SIMULATOR_PORT | 4000 | Local simulator |
| SCHEDULER_TICK_MS | 500 | Scheduler |
| PRIORITY_AGING_MS | 5000 | Scheduler |
| CHECK_CONCURRENCY | 10 per worker process | Check workers |
| CHECK_RATE_PER_SECOND | 50 across the checks queue | Scheduler and check workers |
| CHECK_LEASE_MS | 10000, must exceed the 2000 ms probe deadline | Scheduler and check workers |
| SMTP_HOST, SMTP_PORT | localhost, 1025 for a local test inbox | Email worker |
| SMTP_USER, SMTP_PASSWORD | Optional paired credentials | Email worker |
| MAIL_FROM | pulse@example.test locally | Email worker |

Defaults are initial settings, not benchmark claims. Set the same queue-wide rate across all replicas. For 1,000 simulated monitors, adjust the test quota or use multiple test accounts and record the choice. Reject simulator overrides in production. Keep private destinations blocked except for the exact isolated local simulator configured for development or tests. Never commit live secrets, local database volumes or raw monitoring data.

## 5. Commands, tests and handoff

These are planned commands. Add a script only when the corresponding feature exists. Run from the repository root.

| Purpose | Command |
|---|---|
| Restore dependencies once the lockfile exists | `npm ci` |
| Apply migrations | `npm run db:migrate --workspace backend` |
| Start API | `npm run dev:api --workspace backend` |
| Start scheduler | `npm run dev:scheduler --workspace backend` |
| Start check or email worker | `npm run dev:checks --workspace backend` or `npm run dev:email --workspace backend` |
| Start frontend or simulator | `npm run dev --workspace frontend` or `npm run dev --workspace simulator` |
| Verify a workspace | `npm run typecheck --workspace backend`, `npm test --workspace backend`, `npm run build --workspace backend`. Substitute the affected workspace |

Keep Vitest unit tests in each workspace's `tests/unit/` and integration tests in `tests/integration/`, named `<behavior>.test.ts` or `.test.tsx`. Use Supertest for HTTP contracts. Isolate test data, queues and destinations from development and production. Follow DATABASE.md isolation checks before connecting. Fail closed on missing or shared targets. Use separate test queue prefixes and never flush a shared Redis server.

Every phase specifies exact create/modify paths, affected contracts and environment keys, exclusions, runnable checks and expected results. Update root `PROGRESS.md` with completed work, actual check outcomes, blockers and the next phase. Never claim a future command passed.
