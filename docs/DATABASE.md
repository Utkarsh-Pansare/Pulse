# Pulse — PostgreSQL schema contract

**Repository path** `docs/DATABASE.md` · MVP · 28 December 2026

Use this contract for naming, constraints and persistence. Follow `REQUIREMENTS.md` for behavior and `ARCHITECTURE.md` for process boundaries. Create only the migrations assigned to the current phase.

## Environment isolation

| Neon project | Database | Permitted use |
|---|---|---|
| pulse-dev | pulse_dev | Development API, workers and explicit development migrations via DATABASE_URL |
| pulse-test | pulse_test | Test migrations, integration tests and controlled benchmarks via TEST_DATABASE_URL |

Use separate Neon projects and credentials. Keep the same migration files in both environments. Use small independent pg pools with direct TLS connections. Never clone development data into tests. Only the operator configures credentials in the ignored root .env.

Before any database test, validate both URLs without connecting to development. Require different direct Neon endpoint hosts, different expected database names and TLS. Reject missing, swapped or ambiguous values. Never use a default or fall back to DATABASE_URL. Verify current_database() on the selected connection before migrations or writes. Run tests with test-only fixtures and targeted cleanup. No database drops, blanket truncations or production access. See Phase 01 for negative tests.

## 1. Data model

Seven application tables share one PostgreSQL database. A monitor has at most one transient run slot. Completed observations live in check_results. Redis can be rebuilt from pending work in PostgreSQL.

```mermaid
erDiagram
    users ||--o{ monitors : owns
    monitors ||--o| monitor_runs : reserves
    monitors ||--o{ check_results : records
    monitors ||--o{ incidents : experiences
    incidents ||--|{ incident_events : tracks
    incidents ||--o{ notifications : queues
```

- Use snake_case. Every column is NOT NULL unless marked with a trailing question mark on its type. The question mark is documentation shorthand. Unspecified defaults require explicit values.
- Use application-generated UUIDs, UTC instants in timestamptz and integer milliseconds for durations. Use text with CHECK constraints for closed sets. PK and FK mean primary and foreign key. All FKs use ON DELETE RESTRICT. No hard deletes of users, monitors or history in the MVP.
- For each table, comma-separated column names share the type and rule. Set updated_at explicitly on writes. Use parameterized SQL and the same checked-out pg client for an entire transaction.
- Owner checks follow monitors.user_id through joins. Never trust a user ID supplied in a request body. No response bodies, JWTs, plaintext passwords or provider secrets in these tables.

## 2. Tables

### users

| Column | Type | Rule |
|---|---|---|
| id | uuid | PK |
| name | text | Trimmed, nonempty |
| email | text | Trimmed lowercase, UNIQUE, nonempty. Also the email alert destination |
| password_hash | text | Nonempty. Never return in API responses |
| token_version | integer | Default 0, nonnegative. Increment on password change or sign-out to invalidate existing sessions for this account |
| created_at, updated_at | timestamptz | Default now() |

### monitors

| Column | Type | Rule |
|---|---|---|
| id | uuid | PK |
| user_id | uuid | FK users.id, immutable |
| name | text | Trimmed, nonempty |
| url | text | Immutable approved GET URL, no credentials |
| status | text | ACTIVE by default, PAUSED or ARCHIVED |
| priority | text | CRITICAL, STANDARD or LOW |
| scheduling_mode | text | FIXED, PRIORITY or ADAPTIVE |
| latency_threshold_ms | integer | 1 through 1999. Global timeout is 2000 ms |
| notifications_enabled | boolean | Default true |
| revision | integer | Default 1, positive. Increment on configuration or lifecycle changes |
| health | text | UNKNOWN by default, HEALTHY, DEGRADED, SUSPECTED, DOWN or RECOVERING |
| healthy_streak | integer | Default 0, nonnegative. Counts healthy scheduled results only |
| first_failure_at | timestamptz? | First failure pending confirmation or belonging to the open outage |
| last_check_at | timestamptz? | Latest applied scheduled observation finish |
| next_check_at | timestamptz? | Present exactly when ACTIVE. Retain while a check is in flight |
| created_at, updated_at | timestamptz | Default now() |

Keep lifecycle and health independent. SUSPECTED encodes one failure and RECOVERING encodes one recovery success. Avoid additional counters for these two-state rules. Use first_failure_at only in SUSPECTED, DOWN or RECOVERING. On resume clear unconfirmed suspicion, reset healthy_streak and set health to DOWN for an open incident or UNKNOWN otherwise. Manual requests never change these fields.

### monitor_runs

One row per reserved monitor. Deleting the slot releases it. Keep its identity in check_results after completion.

| Column | Type | Rule |
|---|---|---|
| monitor_id | uuid | PK and FK monitors.id. Enforces one slot per monitor |
| run_id | uuid | UNIQUE. Stable across retries |
| revision | integer | Positive snapshot of monitors.revision |
| kind | text | SCHEDULED or MANUAL |
| scheduled_at | timestamptz | Original due time or accepted manual request time |
| state | text | PENDING by default or RUNNING |
| dispatch_attempt | integer | Starts at 0. Increment for each queue submission attempt |
| dispatch_after | timestamptz | Default now(). Next time a pending slot can be dispatched again |
| execution_token | uuid? | Fresh worker claim token |
| started_at, lease_until | timestamptz? | Current attempt start and expiry |

All three claim fields must be populated together for RUNNING and null for PENDING. Expiry must follow start. Before queue submission, commit the attempt number and a future reconciliation deadline. A failed submission is recoverable after that deadline. Reclaims keep run_id, invalidate the old token and reset claim fields. Never hold a database lock across a network request.

### check_results

| Column | Type | Rule |
|---|---|---|
| run_id | uuid | PK copied from the slot. No FK to the transient slot |
| monitor_id | uuid | FK monitors.id |
| revision | integer | Positive revision at reservation |
| kind | text | SCHEDULED or MANUAL |
| scheduled_at | timestamptz | Original due time |
| started_at | timestamptz? | Null when a run never started |
| finished_at | timestamptz | Observation completion or time a gap was recorded |
| duration_ms | integer? | Nonnegative measured elapsed time. Null for GAP |
| outcome | text | HEALTHY, DEGRADED, FAILED or GAP |
| http_status | smallint? | 100 through 599 if received |
| error_kind | text? | HTTP_STATUS, TIMEOUT, DNS, CONNECTION, MISSED, WORKER_LOST or INTERRUPTED |

- HEALTHY and DEGRADED require 2xx and no error. FAILED requires HTTP_STATUS with a non-2xx status or TIMEOUT, DNS or CONNECTION with no status. All three observed outcomes require start and duration.
- GAP requires MISSED, WORKER_LOST or INTERRUPTED, no HTTP status and no duration. Use INTERRUPTED for an abandoned manual run. Gaps never affect outage streaks. For a long interruption record the first missed due time and the detection time as a coverage window. Do not invent observations for skipped intervals.
- When present, start must precede or equal finish. Use explicit IS NULL and IS NOT NULL checks in conditional constraints. Exclude manual and GAP rows from scheduled success rates. Compute queue delay from started_at minus scheduled_at.

### incidents

| Column | Type | Rule |
|---|---|---|
| id | uuid | PK |
| monitor_id | uuid | FK monitors.id |
| first_failure_at | timestamptz | Copy from monitor on confirmation |
| confirmed_at | timestamptz | Time of incident recording after second failure |
| recovery_started_at | timestamptz? | First success in current recovery attempt |
| resolved_at | timestamptz? | Second consecutive success. Null means open |
| cause | text | HTTP_STATUS, TIMEOUT, DNS or CONNECTION from confirming failure |

Require first_failure_at ≤ confirmed_at ≤ recovery_started_at ≤ resolved_at for populated times. Resolution requires a recovery start. Reset recovery_started_at after a failed recovery and retain its earlier value in event history. A recovered incident keeps both recovery timestamps. Use resolved_at as the sole open/closed indicator. For simulator benchmarks, separately capture the time the incident transaction commits. Do not substitute the time the HTTP check finished.

### incident_events

| Column | Type | Rule |
|---|---|---|
| id | uuid | PK |
| incident_id | uuid | FK incidents.id |
| run_id | uuid | FK check_results.run_id, UNIQUE. One transition per observation |
| event_type | text | OPENED, RECOVERING, RECOVERY_FAILED or RESOLVED |
| occurred_at | timestamptz | Transition time |

Append only on transitions. Verify the observation belongs to the incident's monitor within the locked transaction. Repeated failures while DOWN produce check records without additional transition events.

### notifications

One durable email delivery record per enabled transition. The dashboard reads incident history even when email is disabled.

| Column | Type | Rule |
|---|---|---|
| id | uuid | PK. Provider idempotency key when supported |
| incident_id | uuid | FK incidents.id |
| event_type | text | OPENED or RESOLVED. UNIQUE (incident_id, event_type) |
| state | text | PENDING by default, SENDING, SENT or FAILED |
| attempts | integer | Default 0, nonnegative. Increment on delivery claim |
| next_attempt_at | timestamptz? | Default now(). Present exactly when PENDING |
| claim_token | uuid? | Fresh delivery claim |
| lease_until | timestamptz? | Delivery expiry |
| last_error | text? | Sanitized failure summary |
| created_at | timestamptz | Default now() |
| sent_at | timestamptz? | Present exactly when SENT |

Both claim fields are present exactly when SENDING. Reclaim expired attempts with bounded retries. Mark exhausted work FAILED. Resolve the recipient through the owning account. A unique notification prevents duplicate records. An ambiguous provider response can still cause duplicate delivery.

## 3. Index plan

Add each index in its owning migration. PK and UNIQUE constraints already supply indexes.

| Table | Index keys | Predicate or purpose |
|---|---|---|
| monitors | (user_id, updated_at DESC, id) | Owner dashboard and account limits |
| monitors | (next_check_at, id) | WHERE status = 'ACTIVE' |
| monitor_runs | (dispatch_after) | WHERE state = 'PENDING' |
| monitor_runs | (lease_until) | WHERE state = 'RUNNING' |
| check_results | (monitor_id, finished_at DESC, run_id) | Monitor history and time windows |
| incidents | UNIQUE (monitor_id) | WHERE resolved_at IS NULL |
| incidents | (monitor_id, confirmed_at DESC) | Incident history |
| incident_events | (incident_id, occurred_at, id) | Timeline |
| notifications | (next_attempt_at) | WHERE state = 'PENDING' |
| notifications | (lease_until) | WHERE state = 'SENDING' |

Use partial unique indexes for conditional uniqueness. Defer partitions, aggregate tables and other indexes until representative query plans show a need. Keep history intact through the MVP benchmarking period.

## 4. Transaction rules

1. **Create monitor.** Lock the owner row before counting non-archived monitors and inserting. Apply the configured quota within that transaction.
2. **Reserve.** Lock the monitor first, then its slot. Scheduled selection skips already locked monitors and excludes occupied slots. Recheck eligibility under lock. Manual requests use the same slot. Commit before enqueue.
3. **Claim.** Lock in the same order. Require active status, matching revision, current run and eligible pending state. Commit the new token and lease before HTTP execution.
4. **Apply.** Lock in the same order. Require matching run, revision, unexpired lease and token. Insert the result once. On duplicate, never reapply effects. For scheduled observations update monitor state and due time, incident, event and pending email together. Release only the matching slot. For manual results skip all scheduled changes. Roll back the whole transaction on failure. Acknowledge only after commit or verified obsolete delivery.
5. **Invalidate.** On edit, pause or archive increment revision and cancel pending slots. Retain a running slot until completion or expiry. A stale owner may release its own obsolete slot but cannot overwrite newer state. Reject archive during an open incident.
6. **Recover.** Reconcile expired slots. Retry timely work under the same run ID or finalize one GAP and release the slot. Preserve open incidents. Advance overdue schedules without a burst of catch-up requests.
7. **Deliver.** Claim pending notifications in a short transaction. Send outside the transaction. Finalize using the claim token. Email failure cannot roll back or reopen an incident.

## 5. Migrations and verification

- Place forward-only SQL files under `backend/migrations/NNN_description.sql`. Use the next unused three-digit number. Each phase names exact files. Apply in order and track migrations in schema_migrations (filename text PK, applied_at timestamptz default now()). Commit each schema change and ledger record together. Never rewrite an applied migration.
- Create users before monitors, monitors before slots/results/incidents, and both results and incidents before events. Add notifications after incidents. No tables for future features.
- In a disposable PostgreSQL database apply migrations from empty, then rerun and expect no pending changes. Verify owner isolation, one slot per monitor, one open incident, one result per run and one notification per transition.
- Race two claimants, replay a completed result, expire a worker token and force a transaction rollback after the result insert. Verify no partial transitions, duplicate counts or overwritten newer state. Confirm a second incident can open after the first resolves.
