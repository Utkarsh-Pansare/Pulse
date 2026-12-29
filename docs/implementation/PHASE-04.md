# Phase 04 of 12 — Local failure simulator and HTTP probe

**Goal** — Run a reproducible API simulator on loopback and prove a standalone backend probe classifies real local responses correctly. This phase ends at the function boundary. Saving a monitor still sends no request.

## Start

Read AGENTS.md, local PROGRESS.md, FR-03 and FR-08 in docs/REQUIREMENTS.md, the check_results fields in docs/DATABASE.md and the relevant simulator paths in docs/STRUCTURE.md. Inspect Phase 03 target validation and the current npm scripts. Preserve existing signatures where possible. The reported baseline is 108 offline and 13 Neon tests.

## Exact paths

Create or reconcile these files if resuming.

| Path | Owns |
|---|---|
| `simulator/package.json`, `simulator/tsconfig.json` | Private ESM npm workspace named simulator, TypeScript conventions matching backend. Include dev, typecheck, build, test and start scripts. |
| `simulator/src/scenarios.ts` | Pure scenario selection by seed and time elapsed since startup |
| `simulator/src/server.ts` | Node HTTP server factory, loopback-only CLI, graceful shutdown and independent event log |
| `simulator/tests/unit/scenarios.test.ts` | Seed replay, time boundaries and recovery transitions |
| `simulator/tests/integration/server.test.ts` | Local route behavior on an ephemeral port and clean shutdown |
| `backend/src/modules/checks/probe.ts` | One bounded GET, classification and cancellation |
| `backend/tests/unit/probe.test.ts` | Classification, target checks, DNS policy and timeout tests using fakes |
| `backend/tests/integration/probe.test.ts` | Real loopback requests, slow headers, redirects, timeout and cancellation |

Modify root `package.json`, `package-lock.json`, `.env.example`, `PROGRESS.md` and `backend/package.json` for workspace registration, scripts and handoff. Only if needed, extend `backend/src/modules/monitors/target.ts` and `backend/src/config/env.ts`. Prefer Node built-ins. Reuse a reliable address classifier or add one small maintained IP library if needed. Explain any new runtime dependency. No cross-workspace imports from simulator into production backend code.

## Local simulator

Bind to 127.0.0.1 only. Default SIMULATOR_PORT to 4000. Use SIMULATOR_ORIGIN=http://127.0.0.1:4000 only in a local development shell or injected test configuration. Leave it blank by default in .env.example. Keep ALLOWED_MONITOR_ORIGINS unchanged. No production simulator override. Accept an optional integer CLI argument --seed with default 42. Do not load database credentials in the simulator.

| Local GET | Expected response |
|---|---|
| /healthy | Prompt 200 |
| /slow | 200 after 900 ms before headers |
| /failure | 500 |
| /unavailable | 503 |
| /timeout | Delay headers for 3,000 ms, then 200 if still connected |
| /unstable | Seeded 200 or 503 per elapsed one-second slot |
| /degraded | 200 with delay increasing by 100 ms per elapsed second, capped at 1,500 ms |
| /recovery | 200 for the first 5 seconds, 503 from second 5 up to 35, then 200 |

Use elapsed time at request arrival. Identical seeds and elapsed times must give identical scenarios regardless of request count. Log planned outage and recovery offsets at startup and actual transition timestamps independently of incoming requests. Fake time in unit tests instead of waiting 35 seconds. Return 404 for unknown routes. Cancel delayed responses on disconnect. No control panel or public API routes.

## Probe contract

- Export probeOnce from probe.ts. Accept a URL, latencyThresholdMs, the existing target policy and optional caller AbortSignal. Return startedAt and finishedAt as UTC timestamps, integer durationMs, nullable httpStatus, outcome and nullable errorKind. Phase 05 supplies run identity and scheduling metadata.
- Apply Phase 03 policy again immediately before connecting. For approved regular destinations, validate all resolved addresses and use a validated address for the actual connection while preserving the original hostname, Host and TLS verification. Reject disallowed or mixed address sets. Avoid a second unchecked DNS lookup. Only the exact configured local simulator may use loopback. Use fake resolution and transport for all nonlocal tests.
- Issue one GET without credentials, redirects or retries. Start a single 2,000 ms deadline before DNS, including connect and TLS, ending at final response headers. Measure elapsed time with a monotonic clock. Release the body immediately and never store or log it. Clear timers and abort listeners on every exit. Late completions must not settle twice.
- A timely 2xx is HEALTHY up to and including the threshold, DEGRADED above it. Other statuses are FAILED with HTTP_STATUS and the actual code. Map timeout, DNS and connection failures to FAILED with TIMEOUT, DNS or CONNECTION and null status. Caller cancellation or a denied destination is a distinct typed error, never endpoint downtime. The worker will handle interrupted observations later.
- No global worker pool here. Verify a small concurrent batch with a test-owned limit of three. Keep timers, outcomes and cancellation isolated per request.

## Out of Scope

No new Pulse endpoints, SQL changes, database writes by probes, real public targets, Redis, Docker, scheduler, job leases, incident processing, UI, load tests or Phase 05. Never edit the private .env.

## Done

From the repository root after updating the root lockfile, run in PowerShell.

```powershell
npm ci
npm run typecheck --workspace simulator
npm run build --workspace simulator
npm test --workspace simulator
npm run typecheck --workspace backend
npm run build --workspace backend
npm test --workspace backend
npm run test:db --workspace backend
```

Keep backend probe tests in the offline suite. Use only the guarded pulse_test pool for existing DB regression tests. Ensure the new tests need no Neon credentials. Verify a 500 ms threshold against fast and slow responses, both failure statuses, a timeout, an unfollowed redirect and a fast response with a delayed body. No brittle exact milliseconds. Confirm the test server closes and no timers hang.

Smoke-test the real simulator with the actual backend function. Start `npm run dev --workspace simulator -- --seed 42` in a separate process. Use a temporary inline Node invocation from the backend workspace against the compiled probe and an injected development simulator origin. Check /healthy, /slow, /failure and /timeout in that order. Expect HEALTHY, DEGRADED, FAILED/HTTP_STATUS and FAILED/TIMEOUT. Record the working invocation in PROGRESS.md. Stop only the server started for this check.

## Handoff

Update PROGRESS.md with exact paths, dependencies, scripts, CLI seed, simulator origin, probe signature, verification counts and any skipped checks. Record that Phase 05 must add WSL2 Redis, fixed scheduling, job ownership, result persistence and manual check routes. Stop after Phase 04.
