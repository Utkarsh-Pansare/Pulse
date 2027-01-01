# Pulse — Repository structure and conventions

Paths are relative to the repository root and use forward slashes.

## 1. Repository ownership

The repository uses three npm workspaces and one root lockfile. Run workspace commands from the repository root.

| Path | Responsibility |
|---|---|
| `README.md` | Verified setup, run and demo instructions |
| `docs/PROJECT.md`, `docs/REQUIREMENTS.md` | Product scope, behavior and acceptance criteria |
| `docs/ARCHITECTURE.md`, `docs/DATABASE.md`, `docs/API.md` | Execution order, persistence and wire contracts |
| `docs/STRUCTURE.md` | Paths, process names, configuration and conventions |
| `package.json`, `package-lock.json`, `.gitignore`, `.env.example` | Workspace registration, dependency lock and local defaults |
| `backend/`, `frontend/`, `simulator/` | npm workspaces named backend, frontend and simulator |
| `backend/bench/`, `docs/benchmarks/` | Controlled workload scripts, reproduction commands and measured evidence |
| `docs/DEPLOYMENT.md`, `docs/images/` | Static hosting guide and screenshots of the public demo |

Each workspace owns its package.json, tsconfig.json, src/ and tests/ when needed. Keep build output in its ignored dist/. Put dependencies in the workspace that imports them. No extra workspace for configuration, types or UI components.

## 2. Backend

The paths in this section are relative to `backend/`. The API, scheduler and workers share one TypeScript build and start as separate processes.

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

Each entry below is relative to `backend/src/`. The route table follows the [API contract](API.md).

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

The separate loopback simulator owns fault controls.

### Dependency boundaries

- HTTP handlers validate inputs and authorize access. Workers never import HTTP handlers. Policies and incident transitions accept plain inputs and perform no network or database calls.
- Use parameterized SQL beside the owning operation. Pass the checked-out transaction client through related writes. Avoid generic repositories, base classes, dependency containers and wrappers around single library calls.
- Use BullMQ queue names `checks` and `notifications`. Payloads are `{ runId: string }` and `{ notificationId: string }`. Keep dispatch attempt numbers in deterministic job IDs. PostgreSQL owns business state.
- Database columns use snake_case. Map to camelCase at application boundaries. Use the existing uppercase enum values. Avoid duplicate constants for timeouts, scheduling intervals and incident thresholds.

## 3. Frontend, simulator and benchmarks

| Root-relative path | Responsibility |
|---|---|
| `frontend/src/main.tsx`, `frontend/src/App.tsx` | React bootstrap, session and routes |
| `frontend/src/pages/` | Auth, overview, monitors, monitor details, incidents, notifications, settings and Pulse Lab |
| `frontend/src/components/` | Reused display and form components only |
| `frontend/src/services/api.ts` | Relative `/api/v1` requests, cookie sessions, error handling and build-time demo adapter selection |
| `frontend/src/services/types.ts` | Client wire types matching API.md. No imports from backend source |
| `frontend/src/hooks/useEvents.ts` | One EventSource per signed-in dashboard, reconnection and cleanup |
| `frontend/src/demo/`, `frontend/src/lab/` | Per-tab dashboard simulation and independent Pulse Lab scenarios |
| `frontend/vite.config.ts` | Full-stack development proxy and separate dashboard-demo and Lab build modes |
| `simulator/src/server.ts`, `simulator/src/scenarios.ts` | Local mock routes and seeded failure timelines |
| `backend/bench/`, `docs/benchmarks/` | Seeded offline comparisons, guarded live runs, diagnostics and retained reports |

Use PascalCase for React components, useCamelCase for hooks and kebab-case for other multiword files. Use camelCase functions and variables, PascalCase types and UPPER_SNAKE_CASE constants. Prefer direct imports. Briefly comment non-obvious decisions, especially locking and stale work.

## 4. Environment contract

Copy the root `.env.example` to the ignored `.env` for local use. Backend and simulator scripts load it when present. Supplied process variables take precedence. Static frontend builds use no backend credentials.

| Variable | Local example or default | Consumer |
|---|---|---|
| NODE_ENV | development, test or production | All Node processes |
| PORT | 3000 | API |
| APP_ORIGIN | http://localhost:5173 | API write-origin checks |
| DATABASE_URL | Direct TLS URL for pulse-dev / pulse_dev | Backend processes and migrations |
| TEST_DATABASE_URL | Direct TLS URL for pulse-test / pulse_test | Test migrations, integration tests and controlled benchmarks |
| REDIS_URL | redis://localhost:6379/0 | Scheduler and workers |
| TEST_REDIS_URL | redis://localhost:6379/1 | Isolated local queue tests and live benchmarks |
| JWT_SECRET | 32 random bytes encoded as 64 hex characters, blank in example | API only |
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
| MAIL_FROM | pulse@example.test locally | Email worker |

Defaults are initial settings, not benchmark claims. Set the same queue-wide rate across all replicas. For 1,000 simulated monitors, adjust the test quota or use multiple test accounts and record the choice. Reject simulator overrides in production. Keep private destinations blocked except for the exact isolated local simulator configured for development or tests. Never commit live secrets, local database volumes or raw monitoring data.

## 5. Commands and tests

Run these commands from the repository root.

| Purpose | Command |
|---|---|
| Install locked dependencies | `npm ci` |
| Apply migrations | `npm run db:migrate --workspace backend` |
| Start API | `npm run dev:api --workspace backend` |
| Start scheduler | `npm run dev:scheduler --workspace backend` |
| Start check or email worker | `npm run dev:checks --workspace backend` or `npm run dev:email --workspace backend` |
| Start frontend or simulator | `npm run dev --workspace frontend` or `npm run dev --workspace simulator` |
| Verify a workspace | `npm run typecheck --workspace backend`, `npm test --workspace backend`, `npm run build --workspace backend`. Substitute the affected workspace |
| Build the static demo or Lab | `npm run build:demo --workspace frontend` or `npm run build:lab --workspace frontend` |
| Verify benchmark calculations | `npm run bench:test --workspace backend` |

Backend unit and integration tests live in `backend/tests/`. Frontend and simulator tests live in their respective workspace `tests/` directories. HTTP contract tests use Supertest. Run database and pipeline tests sequentially, with the [database isolation guards](DATABASE.md#environment-isolation), test queue prefixes and controlled destinations.
