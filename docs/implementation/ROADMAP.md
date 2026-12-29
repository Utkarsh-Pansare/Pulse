# Pulse — 12 implementation sessions

This plan replaces the 39-session draft. Start at 01. Each row is one planned session with its own PHASE-NN.md brief. Only Phase 01 is issued in this package. Work in order. Each phase depends on the verified handoff from the previous one.

## Scope and exit checks

| Phase | Deliverable | Done when |
|---|---|---|
| 01 | npm workspace, TypeScript API, isolated Neon dev/test connections, SQL migration runner and users table | Clean installation, build, liveness, isolation guards, rollback and repeat migration checks pass. |
| 02 | Validation, error envelope, origin checks, cookie authentication and all account routes | Registration, login, profile, password change and logout pass. Revoked sessions fail. |
| 03 | Monitor migration, approved destinations, owner-scoped management, quotas and lifecycle | Two-account tests prove isolation. Configuration validation, pause, resume and archive tests pass. |
| 04 | Local seeded simulator and bounded HTTP probe function | Healthy, degraded, timeout and failed cases repeat predictably. Destination and redirect checks pass. |
| 05 | Native WSL2 Redis setup, run slots, results, fixed scheduling, BullMQ dispatch, worker leases and manual check routes | A real local probe persists once. Test busy rejection, pause invalidation, obsolete deliveries and recovery after interruption. Keep result application in one transaction ready for Phase 07. |
| 06 | Priority ordering, aging, adaptive intervals and global workload limits | Timing tests cover all tiers, confirmation delay, stable streaks, fairness and bounded concurrency. Use pure policy fixtures for incident states until Phase 07. |
| 07 | Incident and event tables, notification records, transition engine and incident routes | Apply result, incident, next due time and enabled alert atomically. Verify rollback, archive guard, failed recovery, replay and manual isolation. |
| 08 | Email worker, delivery retries, notification list and owner-scoped SSE refresh | Local inbox receives opening and resolution. Mail failure leaves checks running. Revocation and reconnect tests pass. |
| 09 | Monitor analytics, overview, stale status and measured query tuning | Verify windows, percentiles, gaps, paused monitors and observed incident duration with fixtures. Record baseline query plans. |
| 10 | Minimal React client with session, monitor management, check history, dashboard, incidents and settings | Demonstrate creation, injected failure, recovery and live refresh. Keep styling and charts simple. |
| 11 | Reproducible end-to-end, scheduling and capacity benchmarks | Report measured checks, misses, detection latency, throughput and queue delay under comparable workloads. Record limits and avoid unsupported claims. |
| 12 | Container builds, production Compose, Nginx, CI, OpenAPI and README | Verify startup from a clean checkout, streaming, route parity and CI or remote Linux release checks. Report cloud deployment separately. |

## Session discipline

- Skip this roadmap during routine coding. Read AGENTS.md, PROGRESS.md, the current brief and relevant contract sections. Inspect only the code needed for the task.
- Every brief lists exact paths, shared contracts, exclusions, commands, expected outcomes and a short handoff. Run focused checks and summarize results without dumping logs.
- If capacity runs low, finish the current coherent slice, document what remains and continue the same phase next session. Twelve is a planning estimate. Do not drop checks, silently change requirements or begin another phase.
- Never provision external services or send real email as part of local verification. Use the simulator and local inbox.
- Use native npm scripts and separate Neon projects. No Docker Desktop. Keep benchmark writes in pulse-test only. Start small, monitor quotas and stop idle schedulers.
