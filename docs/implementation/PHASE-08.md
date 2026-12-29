# Phase 08 of 12 — Local email delivery, notification history and SSE

**Goal** — Deliver existing Phase 07 notification records to a local test inbox, expose owner-scoped notification history and stream refresh events. Verify recovery and isolation. No real email or cloud mail account.

## Start

Read AGENTS.md and local PROGRESS.md. Inspect the existing scheduler, queue factories, test isolation helpers, authentication and incident fixtures. Read only docs/DATABASE.md notifications, docs/API.md sections 4 and 6, and docs/ARCHITECTURE.md delivery and dashboard. Migration 004 is already applied in both environments. Reported baseline across Phase 07 runs is 188 offline, 11 simulator, 26 database and 8 pipeline tests.

## Exact files

| Create | Responsibility |
|---|---|
| `backend/src/modules/notifications/delivery.ts` | Pending selection, claim, recovery, retry and finalization using existing PostgreSQL helpers |
| `backend/src/modules/notifications/mail.ts` | Small plain-text message builder and local SMTP transport |
| `backend/src/modules/notifications/routes.ts` | Paginated history |
| `backend/src/workers/email-worker.ts` | Worker startup, consumption and graceful shutdown |
| `backend/src/modules/events/stream.ts` | Cookie-authenticated SSE and one shared owner refresh loop |
| `backend/tests/unit/delivery.test.ts` | Deterministic retry, redaction and message tests |
| `backend/tests/integration/notifications.test.ts` | Test database delivery state and history isolation |
| `backend/tests/integration/events.test.ts` | Live stream isolation, expiry, reconnect and cleanup |
| `backend/tests/integration/email-pipeline.test.ts` | Real isolated queue and temporary local SMTP capture |

Modify only as needed: `backend/src/app.ts`, `backend/src/server.ts`, `backend/src/scheduler.ts`, `backend/src/scheduling/dispatch.ts`, `backend/src/queues/index.ts`, `backend/src/config/env.ts`, `backend/src/middleware/auth.ts`, `backend/package.json`, `package-lock.json`, `.env.example` and `PROGRESS.md`. Keep existing dependency versions unless required. Prefer nodemailer for SMTP and a test-only smtp-server capture fixture with necessary types. No external mail service, daemon installation or Docker.

## Shared contracts

- Reuse notifications and existing joins to incidents, monitors and users. No migration. Never create a second notification for a transition.
- Queue name `notifications`, payload `{ notificationId: string }`. Use the existing isolated BullMQ prefix and connection conventions. Add `npm.cmd run dev:email --workspace backend`.
- Example settings below are for the email process only. Use local unauthenticated SMTP for this phase. No private .env edits. Never forward credentials to a test inbox. Tests inject a loopback ephemeral port and synthetic recipients only.

```dotenv
SMTP_HOST=127.0.0.1
SMTP_PORT=1025
MAIL_FROM=pulse@example.test
```

- GET /api/v1/notifications supports incidentId, state, page and limit. Order by created_at then id descending, owner-filter before pagination, return the exact Notification shape and meta from API.md. Omit provider errors and sensitive fields.
- GET /api/v1/events uses the existing session cookie. Return text/event-stream with caching and proxy buffering disabled. Write event: refresh and a data line containing JSON with monitorId as UUID or null, then a blank line. Never include email content, tokens or another user's identifiers.

## Implementation sequence

1. Select due PENDING records in bounded batches from the existing scheduler. Enqueue after database access using a deterministic ID per notification and attempt. Ensure retained failed or completed jobs cannot block redispatch. Reconcile expired SENDING rows. Keep email dispatch failures isolated from monitoring dispatch.
2. Claim a due attempt with one conditional update. Set SENDING, increment attempts, set a new token and expiry, and clear next_attempt_at. An unclaimed, stale, terminal or duplicate job must exit without sending. Resolve the recipient through the monitor owner. Do not change incident state or the original opt-in decision.
3. Send outside transactions with a bounded deadline shorter than the lease. Include monitor name, opening or resolution, incident ID and UTC time. Avoid full URLs, response bodies and credentials. Use the notification ID as a stable message identifier. A successful SMTP response means accepted by the local inbox. A crash after acceptance can still cause duplicate delivery.
4. Finalize only with the matching unexpired claim token. Clear claim fields. Record SENT with sent_at on acceptance. Retry transient transport failures after 5 then 10 seconds, maximum three total claims. Permanent or exhausted failures become FAILED. Store only a sanitized error category. Use PostgreSQL as the sole business retry clock. Redis redelivery must not multiply attempts. Expired claims count toward the limit.
5. Mount the history and SSE routes. Authenticate before sending stream headers. Use one shared non-overlapping poll for connected owners, coalesce changes and refresh on connection and periodic reconciliation. Validate expiry and token_version on active streams. Close revoked or expired sessions. On disconnect release listeners and timers. Stop polling when no clients remain. Never hold a pool client for a stream's lifetime. Use injected timing for tests.
6. Keep verification scoped to fixture owners in pulse_test and a unique Redis DB 1 prefix. Never run the ordinary development scheduler or consume pre-existing pending rows for tests. Start and stop the in-process inbox inside tests. Do not send to external SMTP or require user credentials.

## Out of Scope

No Gmail or third-party mail setup, real recipients, new migrations, frontend, analytics, incident policy changes, production rollout or Phase 09. Do not edit system DNS, weaken TLS, log pg clients or dump environment variables. Avoid unrelated cleanup of pre-existing database owners.

## Done

Run from the Windows repository root. Include new suites in their respective scripts. Run the full DB suite and then the full pipeline suite sequentially.

```powershell
wsl.exe -d Ubuntu -- redis-cli ping
npm.cmd ci
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd test --workspace backend
npm.cmd test --workspace simulator
npm.cmd run test:db --workspace backend
npm.cmd run test:pipeline --workspace backend
git diff --check
```

- Verify exactly one opening and one recovery message in the ordinary local success case. Disabled alerts yield none. Race two claims and replay a SENT job. Verify initial failure then success, permanent failure, exhausted retries, stale completion and expired lease recovery. Monitoring continues while SMTP is unavailable.
- Test two owners. Verify filtered history and pagination, exact SSE framing, no cross-owner event IDs, heartbeat, logout and expiry, fresh reconnect, and cleanup of timers and queue keys.
- If connectivity drops, continue independent offline checks. After normal DNS and connectivity return, rerun interrupted suites in full. Never substitute development credentials, hard-code addresses, or count partial runs as passing. Report any temporary test-only fallback and unresolved resets. Keep logs to error codes and timings.
- Review changed paths and untracked files. Clean up only owned fixtures, inbox, queue prefix and processes started for verification.

## Handoff

Update PROGRESS.md with routes, dependencies, worker script, settings, suite counts, captured message counts, cleanup and blockers. State whether a separate local inbox is needed for manual demos. No external email verification claims. Stop after Phase 08.
