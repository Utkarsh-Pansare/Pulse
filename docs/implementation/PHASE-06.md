# Phase 06 of 12 — Priority and adaptive scheduling

**Outcome** — Preserve the fixed baseline. Implement priority ordering and adaptive intervals on the existing Phase 05 pipeline. Prove both ordering and persisted next-check times under controlled load.

## Start and boundaries

Read AGENTS.md and the current local PROGRESS.md. Consult only FR-04 and NFR-09–11 in docs/REQUIREMENTS.md, scheduling in docs/ARCHITECTURE.md and the monitors and monitor_runs fields in docs/DATABASE.md. Inspect actual Phase 05 reservation, pending dispatch, completion and test helpers. Reported baseline is 159 backend offline, 16 DB, 11 simulator and 6 pipeline tests.

Windows runs Node. Redis runs in WSL2. Previous verification needed a temporary WSL keepalive and process-local Neon DNS fallback. Try normal connectivity first. Use existing documented temporary procedures only if needed. Keep normal TLS verification, hostname and database isolation. Never hard-code IPs, edit system DNS or commit environment workarounds. If there is no Git metadata, review changed paths against this list.

## Exact file scope

| Path | Work |
|---|---|
| `backend/src/scheduling/policy.ts` | Extend the existing pure interval policy and define ordering rules |
| `backend/src/scheduling/dispatch.ts` | Apply ordered selection and preserve dispatch order under the existing budget |
| `backend/src/modules/checks/runs.ts` | Update due or pending SQL only where those queries live |
| `backend/src/modules/checks/apply.ts` | Update streak and next due time atomically for eligible scheduled observations |
| `backend/src/config/env.ts`, `.env.example` | Add scheduler-only aging setting |
| `backend/tests/unit/policy.test.ts` | Create or extend deterministic timing and ordering tests |
| `backend/tests/unit/dispatch.test.ts` | Extend capacity, ordering and handoff tests |
| `backend/tests/integration/checks.test.ts` | Verify persisted streaks, next dates and replay isolation |
| `backend/tests/integration/pipeline.test.ts` | Add one short real queue test under contention |
| `PROGRESS.md` | Update handoff after checks |

Only if necessary for existing wiring, modify `backend/src/scheduler.ts`, `backend/src/modules/monitors/queries.ts` or the test file selection in `backend/package.json`. No new dependencies. If an operation lives elsewhere, identify its actual path and make the smallest equivalent change there. Record the deviation.

## Shared contracts

- Add `PRIORITY_AGING_MS=5000` to .env.example. Default to 5000 when omitted. Reject nonpositive or noninteger values at scheduler startup. Leave the private .env untouched.
- Reuse monitors.scheduling_mode, priority, healthy_streak, health and next_check_at. Reuse scheduled_at, started_at and finished_at. No migrations, API changes, new Redis keys for policy state, queue renaming or payload changes.
- Preserve Phase 05 limits, rate controls, cancellation, recovery, one-slot ownership, revision checks, token validation and non-overlap. One scheduler, one checks queue. No extra timers per monitor.

## 1. Choose the next interval

| Priority | Normal | Adaptive stable | First failure confirmation |
|---|---:|---:|---:|
| CRITICAL | 5 s | 5 s | 2 s |
| STANDARD | 30 s | 60 s | 5 s |
| LOW | 60 s | 120 s | 10 s |

Use one interval table. Accept explicit timestamps and state. Do not read the wall clock in policy functions.

1. FIXED and PRIORITY always use normal intervals except for first-failure confirmation. ADAPTIVE uses the stable interval immediately after the tenth consecutive HEALTHY scheduled result and on subsequent healthy results. Count the current committed observation exactly once.
2. DEGRADED and FAILED reset the healthy streak. A degraded success returns to the normal interval. Base regular due times on the actual check start. Skip obsolete slots after a delay using the existing recovery rules.
3. In every mode, the first failure outside an incident schedules one confirmation from the failed check's finish. Repeated failures use normal intervals. Reuse existing Phase 05 state if sufficient. Otherwise use the existing SUSPECTED value and first_failure_at to represent an unconfirmed failure streak until Phase 07. Clear suspicion on a subsequent success. Do not invent DOWN or create incidents.
4. Accept explicit open, recovering and just-resolved context in the pure policy for Phase 07. Normal intervals apply during open incidents and recovery. On resolution reset the stability streak to zero. Test these branches with fixtures only. No reads from future tables.
5. Manual results, stale or duplicate completions and coverage gaps never advance or reset stability streaks. GAP rescheduling stays with existing recovery logic. Preserve pause/resume behavior. Apply all scheduled state changes in the existing result transaction.

## 2. Order due work fairly

- Select only eligible work due at a single captured tick time. Preserve existing owner and fixture filters, locks and batch limits. Never preselect an arbitrary LIMIT and sort only that subset. Order before limiting. Return rows in deterministic order even if the reservation update itself returns unordered rows.
- FIXED compares earliest due time then monitor UUID ascending, independent of configured tier. Priority and adaptive monitors share the same ordering. Assign LOW=0, STANDARD=1, CRITICAL=2. Effective rank is min(2, base + floor(max(0, nowMs - dueMs) / PRIORITY_AGING_MS)). Sort rank descending, due time ascending, then UUID ascending. Never persist a temporary priority boost.
- Mixed-mode MVP convention: FIXED participates at rank 1 regardless of configured tier and ages by the same rule. This keeps FIXED monitors in due order relative to one another. Test this explicitly. Keep comparison workloads homogeneous.
- Carry selection order through pending dispatch and enqueue. Preserve manual eligibility, interrupted-work recovery and backpressure. Avoid queue-wide priority rewrites. Verify dispatch order independently of worker completion order. Derive queue delay by tier from existing timestamps in tests.
- Avoid loading all monitors into Node. If ranking in SQL, use parameterized time and aging values and test against deterministic expected ordering. Keep one production ranking implementation.

## 3. Acceptance checks

Use injected timestamps for waiting periods. Avoid long sleeps and sustained Neon polling.

- STANDARD with a healthy streak of 8 stays at 30 s after one success, then moves to 60 s on the next. LOW reaches 120 s. CRITICAL stays at 5 s. One DEGRADED resets stability. Verify FIXED and PRIORITY never extend.
- Critical starts at t=4 s and times out at t=6. Confirmation is due at t=8. A failed confirmation starting at t=8 and ending at t=10 schedules t=13. A replay changes nothing.
- At 4,999 ms LOW still ranks below STANDARD. At 5,000 ms it ties and wins if older. At 10,000 ms it competes with CRITICAL. Verify a newly due critical job beyond a batch cutoff wins against unaged lower tiers. Test equal deadlines, UUID ties and a future job.
- Seed the same due set under FIXED, PRIORITY and ADAPTIVE. Prove the fixed baseline remains chronological, and PRIORITY and ADAPTIVE produce identical order before interval adaptation. Demonstrate eventual service under sustainable arrivals.
- In pulse_test, seed streak 9 and persist a real scheduled success. Assert exactly one increment and correct next_check_at. Replay and run a manual check. Neither changes the schedule. Verify an expired claim cannot overwrite the newer result.
- Use the local simulator and fixture-scoped scheduler with a single dispatch slot to prove selection under contention. Use only guarded pulse_test and TEST_REDIS_URL database 1 with a unique test prefix. No Redis flush. Clean up owned fixtures, queue keys, test workers and simulator even after failure.

## Out of Scope

No Phase 07 incident persistence, alerting, dashboard, formal benchmarks, schema changes, infrastructure reconfiguration or production probes. Do not claim a percentage saving from fixtures.

## Done

Run from the repo root in PowerShell. Confirm the Ubuntu Redis instance is available before the pipeline suite.

```powershell
wsl.exe -d Ubuntu -- redis-cli ping
npm.cmd run typecheck --workspace backend
npm.cmd run build --workspace backend
npm.cmd test --workspace backend
npm.cmd test --workspace simulator
npm.cmd run test:db --workspace backend
npm.cmd run test:pipeline --workspace backend
```

Expect PONG, passing suites including the new cases, and zero leftover test queue keys. No development migration or test data. If connectivity blocks a suite, preserve the passing local work and record the exact unrun check.

## Handoff

Update PROGRESS.md briefly with paths, defaults, ordering convention, measured test counts, one example of a verified due time, actual cleanup and temporary environment steps. Flag the Phase 07 replacement of provisional failure-state handling. Stop after Phase 06.
