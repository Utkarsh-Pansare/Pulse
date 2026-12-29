# Pulse — Current handoff

**Phase 08 of 12 complete.** The scheduler dispatches due checks and notifications on independent loops. The email worker claims notification attempts atomically, sends outside the database transaction, and finalizes only an unexpired matching claim. PostgreSQL schedules retries after 5 and 10 seconds, with three total claims. Expired claims use the same limit. A stable Message-ID identifies the notification across attempts. An SMTP acceptance followed by a worker crash before PostgreSQL records it can still produce a duplicate.

## Phase 08 files and local setup

- Added `backend/src/modules/notifications/{delivery,mail,routes}.ts`, `backend/src/workers/email-worker.ts`, and `backend/src/modules/events/stream.ts`.
- Updated `backend/src/{app,server,scheduler}.ts`, `backend/src/middleware/auth.ts`, `backend/src/queues/index.ts`, `backend/src/config/env.ts`, `backend/package.json`, `package-lock.json`, and `.env.example`.
- Added `backend/tests/unit/delivery.test.ts` and `backend/tests/integration/{notifications,events,email-pipeline}.test.ts`.
- Added `nodemailer` for local SMTP and dev dependencies `smtp-server`, `@types/nodemailer`, and `@types/smtp-server` for the capture fixture and TypeScript. Phase 08 uses the existing migration 004 schema.
- Run `npm.cmd run dev:email --workspace backend` with the scheduler for manual delivery demos. A separate local capture inbox is needed for demos. Automated pipeline tests start their own temporary loopback inbox on an ephemeral port. The email process uses `SMTP_HOST`, `SMTP_PORT`, and `MAIL_FROM`. Example values are `127.0.0.1`, `1025`, and `pulse@example.test`.

`GET /api/v1/notifications` returns authenticated owner-scoped notification history. `GET /api/v1/events` streams refresh and heartbeat frames with one shared non-overlapping poll. Monitor summary updates trigger targeted refreshes. Reconnect and periodic account-wide reconciliation cover missed updates and records without a monitor timestamp change. The API closes streams on revocation, expiry, disconnect, or shutdown.

## Verification

| Command | Actual result |
|---|---|
| `wsl.exe -d Ubuntu -- redis-cli ping` | PONG |
| `npm.cmd ci --no-audit --no-fund --fetch-retries=1` | Passed from the root lockfile |
| `npm.cmd run typecheck --workspace backend` | Passed |
| `npm.cmd run build --workspace backend` | Passed |
| `npm.cmd test --workspace backend` | 201 passed |
| `npm.cmd test --workspace simulator` | 11 passed |
| `npm.cmd run test:db --workspace backend` | 34 passed on guarded `pulse_test`, including 3 migration checks, 5 notification tests, and 3 live SSE tests |
| `npm.cmd run test:pipeline --workspace backend` | 11 passed in 84.53 s after the passing database suite. The first run passed all 3 new SMTP tests and 7 of 8 existing pipeline tests. The existing pause-during-probe case hit a probe timeout and passed on rerun. |
| `git diff --check` | Passed, including a whitespace scan of new files |

The initial database run passed 33 of 34 cases. The SSE test now accepts the UTF-8 charset parameter Express adds to the event-stream media type. The full database rerun verified framing, owner isolation, coalescing, heartbeat, logout, expiry, reconnect, and poll cleanup. The SMTP cases verified two accepted messages for the normal opening and resolution, zero for disabled notifications, no extra delivery on replay, one accepted retry after an initial 451, permanent failure, exhausted retries, and continued monitoring during a stalled SMTP send.

Both full runs left the fixture inventory unchanged at two older pipeline owners with 21 monitors and seven slots. Scans found zero check or email pipeline keys in Redis databases 0 and 1. The local SMTP inboxes, simulators, workers, and temporary WSL keepalives shut down. The passing run used normal Neon connectivity and TLS verification.
