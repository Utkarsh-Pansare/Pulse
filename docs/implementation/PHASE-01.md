# Phase 01 of 12 — Runnable backend and isolated Neon databases

**Goal** — Start Express, connect to two preconfigured Neon projects, apply the users migration twice safely and verify a database rollback. This replaces the earlier health-only assignment.

## Inputs

Read root AGENTS.md and PROGRESS.md. Consult only environment isolation, the users table and migration conventions in docs/DATABASE.md, the workspace and environment sections of docs/STRUCTURE.md and GET /health in docs/API.md. No roadmap or full document reread required.

Work from the folder containing AGENTS.md. Use PowerShell on Windows. Check Node 22.12+ or a compatible newer release, and npm 10+. Inspect existing files and preserve user changes. If the private .env or network is unavailable, complete independent checks and report the missing integration checks.

## Exact paths

Create only these files, or reconcile them if resuming. Modify only root PROGRESS.md for handoff. Generated node_modules/ and dist/ are ignored.

| Paths | Responsibility |
|---|---|
| `package.json`, `package-lock.json` | Private pulse root, backend as the sole npm workspace. Generate the lockfile with npm. |
| `.gitignore`, `.env.example` | Ignore dependencies, builds, coverage, logs and real env files. Track the example. Keep the private root .env untouched. |
| `backend/package.json`, `backend/tsconfig.json` | Private ESM workspace backend. Strict TypeScript, ES2022, NodeNext, src to dist. |
| `backend/src/config/env.ts` | Load optional root .env relative to this module in source and build. Preserve process overrides and validate only consumed values. |
| `backend/src/app.ts`, `backend/src/server.ts` | Export createApp() without startup side effects. Server listens and handles SIGINT/SIGTERM. |
| `backend/src/db/pool.ts`, `backend/src/db/migrate.ts` | Pool factory, transaction helper, callable migration runner and CLI. Close one-shot pools. |
| `backend/migrations/001_users.sql` | Exact users contract, including unique normalized email and token_version. |
| `backend/tests/unit/database-target.test.ts`, `backend/tests/integration/health.test.ts`, `backend/tests/integration/database.test.ts` | Supertest liveness and isolated database verification. |

## Build in this order

1. Use Express 5 and pg as runtime dependencies. Add TypeScript, tsx, Vitest, Supertest and required type packages as backend dev dependencies. Use Node built-ins for environment loading. Use .js import suffixes under NodeNext. No Redis client yet.
2. Add backend scripts dev:api (tsx watch), typecheck (tsc --noEmit), build (tsc), start (node dist/server.js), db:migrate (tsx src/db/migrate.ts), test (Vitest run of health.test.ts and database-target.test.ts) and test:db (Vitest run of database.test.ts). Keep the test selection easy to extend. The public GET /health must return exactly HTTP 200 and JSON `{"status":"ok"}` without dependency checks. Test that /api/v1/health is absent.
3. Parse and validate connection strings inside env.ts. Expose separate development and test pool factories. Keep the pool size small (start at 3 per process). Use the direct connection string from Neon unchanged with TLS enabled. Never log the URL or disable certificate verification.
4. The development CLI uses DATABASE_URL only for writes to pulse_dev. Integration tests use only TEST_DATABASE_URL for every connection, migration and fixture. Validate both configurations before either workflow. Use URL parsing and require postgresql or postgres, nonempty credentials, direct Neon hosts ending in .neon.tech, different normalized endpoint IDs, exact database paths /pulse_dev and /pulse_test respectively and sslmode=require, verify-ca or verify-full. Reject -pooler hosts, duplicate query keys and connection overrides. Allow only sslmode and channel_binding query keys in this MVP. Reject incomplete, swapped or shared targets before opening any socket. Use the configured project-specific roles without sharing credentials.
5. After connecting and before any SQL writes, verify SELECT current_database() against the expected name. Pass the verified pool or client explicitly to migrations. Never rely on pg defaults or a fallback URL. Do not create projects, roles or databases. The operator creates them separately.
6. Apply ordered SQL from backend/migrations relative to the module, both from src/db and dist/db. Use schema_migrations(filename text primary key, applied_at timestamptz default now()). Commit each file with its ledger insert on a single checked-out client. Release in finally, roll back on error and close the pool on CLI exit. No migration on API startup.
7. Offline tests use fake URLs and prove missing, swapped, matching, pooled, TLS-disabled and overridden targets fail without connecting. Test valid separate fixtures too. In test:db apply migrations twice to pulse_test only, confirm a single users migration entry, reject a duplicate email and verify a forced transaction rollback leaves no fixture. Use unique fixture values and targeted cleanup. No drops, truncation or resets.

## Shared contracts

GET /health, users and schema_migrations only. Track a root .env.example with these four lines. Keep the user's private .env out of Git. Never read its values into chat, test output or the handoff. No real credentials in commands.

```dotenv
NODE_ENV=development
PORT=3000
DATABASE_URL=
TEST_DATABASE_URL=
```

Allow development, test and production for NODE_ENV. PORT is an integer 1–65535. Liveness, build and offline tests work without either database. Missing or unsafe database configuration must fail the corresponding commands clearly.

## Out of Scope

No Docker files, Redis, WSL setup, BullMQ, local database install, account endpoints, JWT, monitoring, UI, cloud provisioning or Phase 02. No commits or edits to foundational contracts.

## Done

After npm has generated the lockfile, run from the root in PowerShell.

```powershell
node --version
npm --version
npm ci
npm run typecheck --workspace backend
npm test --workspace backend
npm run build --workspace backend
npm start --workspace backend
```

Expect passing offline tests and successful build. While the last command runs, use a second terminal to run `curl.exe -i http://localhost:3000/health`. Expect HTTP 200 and exactly the specified JSON. Stop the process you started. Check invalid PORT fails with a clear error and nonzero exit using the first command below. The next three commands require operator-configured credentials and network access.

```powershell
node --input-type=module -e "process.env.PORT='70000'; await import('./backend/dist/server.js')"
npm run db:migrate --workspace backend
npm run db:migrate --workspace backend
npm run test:db --workspace backend
```

Expect one migration applied on a fresh development database, no pending migration on rerun, and isolated integration tests passing. If credentials are missing or guards fail, do not bypass them. Record the exact remaining checks and mark the phase partial.

## Handoff

Review changed paths, verify one lockfile and confirm secrets stay ignored. Update PROGRESS.md with Phase 01 status, scripts, route, migration, variable names only, actual verification and first blocker. On success mark Phase 02 (authentication and validation) next, awaiting its dedicated brief. Stop.
