# Pulse — HTTP and live event contract

**Repository path** `docs/API.md` · MVP · 28 December 2026

Implement only routes assigned to the current phase. This document owns the public wire format. Use `DATABASE.md` for persistence, `REQUIREMENTS.md` for behavior and `ARCHITECTURE.md` for worker coordination. Generate OpenAPI documentation from these contracts during implementation.

## 1. Conventions

- Prefix all routes below with `/api/v1` except `GET /health`. Use JSON, camelCase keys, UUID strings, UTC ISO 8601 timestamps, integer milliseconds for durations and uppercase enum values. Path parameters start with a colon.
- Return a single resource inside `data`. Lists return `data` as an array plus `meta`. A 204 has no body. SSE and the liveness probe have separate formats.
- Nullable response keys remain present with a null value. In request tables, “optional” means the key may be omitted. Reject unknown request fields, unsupported query parameters, malformed IDs and invalid enum values. PATCH requires at least one allowed field.
- Paginated lists accept page (default 1, minimum 1) and limit (default 20, range 1–100). Return `meta: {page, limit, hasNext}`. Fetch one extra row to determine hasNext. Order newest first by the specified timestamp, then descending ID. Empty lists return 200.
- All routes require a valid session except the probe, registration and login. Authenticate before resource lookup. Use the account from the session for every query, including nested records, aggregates and events. Return 404 for missing or unowned resources. Do not expose claim tokens, hashes, queue metadata or provider errors.
- Use a same-origin HttpOnly cookie named `pulse_session` with Path=/, SameSite=Lax and Secure in production. Verify JWT signature, expiry and account token version. Validate the configured application Origin for every write, including login and registration. Never send JWTs in URLs or JSON. Respond with Cache-Control: no-store for private data.

### Errors

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Check the highlighted fields.",
    "fields": {"latencyThresholdMs": "Expected an integer from 1 to 1999."}
  }
}
```

Only validation errors need fields. Clients branch on code. Do not include stack traces, secrets or raw SQL.

| HTTP | Codes |
|---|---|
| 400 | INVALID_JSON, VALIDATION_ERROR |
| 401 | UNAUTHENTICATED, INVALID_CREDENTIALS |
| 403 | ORIGIN_REJECTED, TARGET_NOT_ALLOWED |
| 404 | NOT_FOUND |
| 409 | EMAIL_IN_USE, MONITOR_LIMIT, MONITOR_BUSY, INVALID_TRANSITION, OPEN_INCIDENT |
| 415 | UNSUPPORTED_MEDIA_TYPE for non-JSON request bodies |
| 429 | RATE_LIMITED with Retry-After in seconds |
| 500 / 503 | INTERNAL_ERROR / SERVICE_UNAVAILABLE |

## 2. Health and accounts

| Method and path | Body | Success |
|---|---|---|
| GET /health | None | 200 raw `{"status":"ok"}` for API process liveness only |
| POST /auth/register | name, email, password | 201 User. Sign in separately |
| POST /auth/login | email, password | 200 User and session cookie |
| GET /auth/me | None | 200 User |
| PATCH /auth/me | name | 200 updated User |
| POST /auth/password | currentPassword, newPassword | 204, invalidate all sessions and clear cookie |
| POST /auth/logout | None | 204, invalidate all sessions and clear cookie |

**User** — id, name, email, createdAt, updatedAt. Profile edits cover the display name. Email remains the account identifier and alert destination. Trim names to 1–100 characters. Trim and lowercase valid emails, maximum 254 characters. New passwords accept 12–128 characters without trimming. Verify the current password before changing it. Use the same INVALID_CREDENTIALS response for unknown emails and incorrect passwords.

## 3. Monitor management

| Method and path | Input | Success |
|---|---|---|
| POST /monitors | Create fields below | 201 Monitor |
| GET /monitors | Page controls and optional status, health, priority | 200 Monitor list by updatedAt. Exclude archived unless explicitly requested |
| GET /monitors/:id | None | 200 Monitor including archived history access |
| PATCH /monitors/:id | Editable fields below | 200 Monitor |
| PATCH /monitors/:id/status | status only | 200 Monitor |
| POST /monitors/:id/checks | No body | 202 manual run receipt and Location header |
| GET /monitors/:id/checks | Page controls and optional range, kind, outcome | 200 Check list by finishedAt then runId |
| GET /monitors/:id/checks/:runId | None | 202 pending or running receipt, 200 completed Check |

| Create field | Rule | Editable |
|---|---|---|
| name | Required, trimmed 1–100 characters | Yes |
| url | Required, approved absolute HTTP(S) URL without credentials or fragment. Apply destination policy again at execution | No |
| priority | Required, CRITICAL, STANDARD or LOW | Yes |
| schedulingMode | Optional, FIXED, PRIORITY or ADAPTIVE. Default ADAPTIVE | Yes |
| latencyThresholdMs | Required integer 1–1999 | Yes |
| notificationsEnabled | Optional boolean, default true | Yes |

The UI previews FR-04 intervals before submission. GET, the 2,000 ms timeout, acceptable 2xx statuses and interval policy are server-defined. Only ACTIVE and PAUSED monitors are editable. Count both toward the account quota. Status transitions are ACTIVE ↔ PAUSED and either to ARCHIVED. Repeating the current status is a no-op. Archive is terminal and returns OPEN_INCIDENT if an outage is unresolved. Preserve history. There is no delete route.

**Example create response** — This example lists the complete Monitor shape. lastCheckAt and nextCheckAt are nullable. Set nextCheckAt to null when inactive. health is UNKNOWN, HEALTHY, DEGRADED, SUSPECTED, DOWN or RECOVERING. Staleness is a separate boolean. Derive it from an overdue scheduled result or a subsequent coverage gap until a valid scheduled result arrives. Paused and archived monitors display their lifecycle status.

```json
{
  "data": {
    "id": "af80b08e-862b-49be-a34a-f22173167f85",
    "name": "Login health",
    "url": "https://api.example.com/health",
    "priority": "CRITICAL",
    "schedulingMode": "ADAPTIVE",
    "latencyThresholdMs": 500,
    "notificationsEnabled": true,
    "status": "ACTIVE",
    "health": "UNKNOWN",
    "isStale": false,
    "lastCheckAt": null,
    "nextCheckAt": "2026-12-28T10:00:05.000Z",
    "createdAt": "2026-12-28T10:00:00.000Z",
    "updatedAt": "2026-12-28T10:00:00.000Z"
  }
}
```

**Manual checks** — Require ACTIVE and rate-limit per account. Return 409 MONITOR_BUSY for an occupied slot. Reserve before sending 202. Set Location to the nested check URL. Poll that URL while 202, honoring Retry-After. On cancellation by a configuration change, preserve an interrupted manual GAP so the receipt resolves. Manual checks never change scheduled health, intervals, incidents or statistics.

**Receipt** — runId, monitorId, kind (MANUAL), state (PENDING or RUNNING), scheduledAt.

**Check** — runId, monitorId, kind (SCHEDULED or MANUAL), scheduledAt, startedAt (nullable), finishedAt, durationMs (nullable), outcome (HEALTHY, DEGRADED, FAILED or GAP), httpStatus (nullable), errorKind (nullable, values from check_results). Default history includes both kinds and gaps. Resolve completed results before pending slots. Match both path IDs and the owner.

## 4. Incidents and notifications

| Method and path | Query | Success |
|---|---|---|
| GET /incidents | Page controls and optional monitorId, state (OPEN or RESOLVED) | 200 Incident list by confirmedAt |
| GET /incidents/:id | None | 200 Incident with events in ascending occurredAt then ID order |
| GET /notifications | Page controls and optional incidentId, state | 200 Notification list by createdAt |

- **Incident** — id, monitorId, state, firstFailureAt, confirmedAt, recoveryStartedAt (nullable), resolvedAt (nullable), cause. Derive OPEN from a null resolvedAt. Include RECOVERING monitors among open incidents.
- **Event** — id, runId, eventType (OPENED, RECOVERING, RECOVERY_FAILED or RESOLVED), occurredAt.
- **Notification** — id, incidentId, eventType (OPENED or RESOLVED), state (PENDING, SENDING, SENT or FAILED), attempts, createdAt, nextAttemptAt (nullable), sentAt (nullable).
- The engine owns transitions and delivery. No manual resolution, public queue operations or alert replay endpoints.

## 5. Analytics

| Method and path | Query | Success |
|---|---|---|
| GET /analytics/overview | Optional range | 200 Overview for the account |
| GET /monitors/:id/analytics | Optional range | 200 Summary and chronological buckets for that monitor |

Allowed ranges are 1h, 24h (default), 7d and 30d. Apply the same range default to check history. Use a single server timestamp for the exclusive window end and include finishedAt in [from, to). Use successive buckets from the window start of 1 minute, 15 minutes, 1 hour or 6 hours respectively.

- **Overview** — from, to, activeMonitorCount, countsByHealth (all six keys including zeros), staleCount, openIncidentCount, metrics. Count open incidents across the account, including paused monitors. Health counts, staleCount and metrics use active monitors only. Health counts use last known health and may include stale monitors.
- **Summary** — monitorId, from, to, metrics, buckets. Each bucket contains from, to and metrics. Include empty buckets.
- **Metrics** — completedChecks, failedChecks, gapCount, successRatePct, p50Ms, p95Ms, p99Ms, observedIncidentMs. Count scheduled observations only. Exclude gaps from completedChecks. Count GAP records separately. Compute success percentage on a 0–100 scale. Compute nearest-rank percentiles from healthy and degraded durations only. Missing denominators or samples yield null. Aggregate raw observations for the whole window.
- Sum incident intervals from firstFailureAt to resolvedAt clipped to the requested window or bucket. Clip open incidents at the window end. Present this as observed incident duration. Never infer uptime from check success rate.

## 6. Live updates

**GET /events** opens one authenticated EventSource per dashboard session. Return 200 text/event-stream, disable proxy buffering and send periodic comment heartbeats. Emit owner-scoped invalidations after committed changes. Use REST for the current resource state.

```text
event: refresh
data: {"monitorId":"af80b08e-862b-49be-a34a-f22173167f85"}

```

Terminate each event with a blank line. A null monitorId requests an account-wide refresh. Coalesce bursts. Refresh affected lists, details and metrics on events. Fetch a fresh snapshot on connect or reconnect and periodically reconcile missed updates. Close streams on session expiry or revocation. No event replay guarantee.

## 7. Contract checks

- Verify cookie login, 401 after logout, rejected write origins and 404 for another account's nested checks. Confirm SSE isolation with two accounts.
- Verify invalid input, quota conflicts, status changes, immutable URLs and priority-based interval previews.
- Follow a 202 receipt through completion. Repeat while busy. Confirm manual checks have no scheduled side effects.
- Replay a failed scheduled run. Expect one observation, one incident transition and at most one notification for that transition.
- Verify empty analytics, mixed successful and failed observations, timeouts, coverage gaps, boundary timestamps and open incidents spanning buckets.
- Keep simulator controls, workers and benchmarking tools outside the public API. Add integration tests only in the phase owning each route.
