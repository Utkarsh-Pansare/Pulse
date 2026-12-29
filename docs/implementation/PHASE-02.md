# Phase 02 of 12 — Authentication and account management

**Goal** — Deliver all six account routes, cookie sessions, revocation, validation and consistent errors. Stop before monitor work.

## Inputs

Start at the repository root. Read AGENTS.md and the current local PROGRESS.md. Check Phase 01 exports and npm scripts before editing. Consult only docs/API.md sections 1–2, docs/DATABASE.md users and environment isolation, and docs/STRUCTURE.md middleware and environment keys.

Preserve the working health endpoint, migration and Neon isolation guards. Use the existing test pool factory. Never run automated tests on pulse_dev or expose connection strings. The user reports 19 offline and 3 database tests passed before this phase. Keep their coverage.

## Exact file scope

Create these files or reconcile them if resuming.

| Path | Purpose |
|---|---|
| `backend/src/modules/auth/routes.ts` | Express router, strict request validation and parameterized users queries |
| `backend/src/modules/auth/session.ts` | Password hashing and verification, token signing and verification, shared cookie options |
| `backend/src/middleware/auth.ts` | Write-origin guard and private-route authentication |
| `backend/src/middleware/error.ts` | Shared JSON error mapping and API 404 |
| `backend/tests/unit/auth.test.ts` | Offline validation, session, origin and error checks |
| `backend/tests/integration/auth.test.ts` | Supertest flows with a guarded pulse_test pool and disposable accounts |

Modify only the following paths as needed.

- `backend/package.json` and root `package-lock.json` — dependencies and test selection. Keep one lockfile.
- `backend/src/config/env.ts` and `.env.example` — add the three keys below. Never edit the private .env.
- `backend/src/app.ts` and `backend/src/server.ts` — middleware order, router wiring, runtime dependencies and graceful pool shutdown.
- `backend/tests/integration/health.test.ts` — only if app construction changes. Preserve assertions and offline operation.
- `PROGRESS.md` — short handoff.

## Shared contracts

Use existing 001_users.sql unchanged. No schema or migration changes. Never return password_hash or token_version. Only serialize id, name, email, createdAt and updatedAt inside the data envelope.

| Environment key | Contract |
|---|---|
| APP_ORIGIN | Default http://localhost:5173 in development. Require an explicit origin in production. Validate scheme and host with optional port. |
| JWT_SECRET | Blank in .env.example. Require at least 32 random bytes of secret material for runtime signing. Use 64 hex characters generated locally. Never log it or use a fixed fallback. |
| JWT_TTL_SECONDS | Positive integer, default 86400. Match cookie lifetime to token expiry. |

Use isolated, randomly generated in-memory test secrets. Validate auth config only where needed. Keep db:migrate, build and offline tests independent of a private runtime secret. For a local smoke run where JWT_SECRET is missing, set a temporary random process value in the shell launching the API. Never print or persist it.

| Route under /api/v1 | JSON keys | Success |
|---|---|---|
| POST /auth/register | name, email, password | 201 User, no automatic login |
| POST /auth/login | email, password | 200 User and pulse_session cookie |
| GET /auth/me | None | 200 authenticated User |
| PATCH /auth/me | name | 200 updated User |
| POST /auth/password | currentPassword, newPassword | 204, clear cookie and revoke all sessions |
| POST /auth/logout | None | 204, clear cookie and revoke all sessions |

## Implementation order

1. Reuse installed packages where possible. Suggested additions are argon2, jsonwebtoken and cookie, plus required TypeScript declarations. Use maintained Node 22.12-compatible versions. Use the cookie package for parsing and Express for setting and clearing cookies. Avoid extra framework layers.
2. Keep GET /health public with its original raw JSON. Apply Cache-Control no-store on account responses. Before every API write, including registration and login, require an exact configured Origin. Reject absent, null or mismatched origins with 403 ORIGIN_REJECTED. Enforce JSON for requests with bodies. Allow bodyless logout. Map malformed JSON, unsupported types, validation failures and unknown routes per API.md. Return safe errors without SQL details, secrets or stacks.
3. Apply the exact API.md field rules, including unknown keys, name trimming, lowercase email and untrimmed passwords. Hash asynchronously with Argon2id using library-generated salts, memoryCost 19456 KiB, timeCost 2 and parallelism 1. Normalize email before insert. Handle PostgreSQL duplicate email violations as 409 EMAIL_IN_USE even under concurrent registration.
4. Login must return the same 401 INVALID_CREDENTIALS for an unknown email or bad password. Sign a short JWT payload with sub = user UUID and ver = current token_version. Require expiry, pin HS256 and validate claim types. Use a host-only HttpOnly pulse_session cookie with Path=/, SameSite=Lax and Secure in production. Never return tokens in JSON or accept them through query strings. Clear with matching cookie attributes.
5. For private routes verify the cookie, then load the user by verified subject and compare token_version. Reject invalid, expired, missing or revoked sessions as 401 UNAUTHENTICATED. Keep DB errors distinct from authentication failures. Update only the signed-in user's name.
6. Verify currentPassword before changing the hash. Use conditional updates keyed by user ID and expected token_version. Increment token_version atomically on password change and logout. Check affected rows, update updated_at and clear the cookie after success. A failed password change must preserve existing sessions.
7. Wire npm test to run all offline suites including health. Wire test:db to run the previous DB suite and new account flow on pulse_test only. Avoid parallel migration races. Inject the guarded test pool into the application under test. Never import a listening server in tests. Clean up only exact fixture IDs or unique test addresses in finally blocks and close pools.

## Out of Scope

No Redis, Docker, monitors, frontend, new migrations, roles, OAuth, password reset, email delivery, refresh-token system, global rate-limiting infrastructure or Phase 03 work. Keep the API local during development. No context rewrites or commits.

## Done

Run from the root in PowerShell after installing any workspace dependencies.

```powershell
npm ci
npm run typecheck --workspace backend
npm run build --workspace backend
npm test --workspace backend
npm run test:db --workspace backend
```

- Offline checks pass without Neon or a private JWT secret. Cover missing or incorrect origin, malformed JSON, invalid media type, rejected extra fields, invalid and expired tokens, production cookie flags and existing health behavior.
- Database tests verify normalized registration, duplicate conflict, identical login failure responses, cookie flags, profile access, name-only update, wrong-current-password rejection and absence of sensitive fields.
- Log in twice. Capture both cookies before logout and replay each after logout. Both must receive 401. Repeat with a successful password change. Old password fails, new password works. Confirm 204 responses are empty.
- Confirm the prior migration, rollback and isolation tests remain green. If database access fails, report partial completion. Never bypass isolation checks. Inspect the diff for unexpected paths or secrets.

## Handoff

Update PROGRESS.md with paths, added dependencies, six routes, environment key names only, actual offline and database test counts, failures and next action. Note whether the operator still needs to configure JWT_SECRET for subsequent starts. Stop after Phase 02. Phase 03 covers monitor management and needs its own brief.

Implementation references — [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) and [origin verification](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).
