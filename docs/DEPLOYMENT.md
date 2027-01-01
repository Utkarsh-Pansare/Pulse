# Pulse · Zero-cost hosting readiness

**Decision.** Demonstrate the full monitoring service on demand using the existing Windows and WSL2 setup. Keep the API, scheduler and workers as separate processes with PostgreSQL and BullMQ/Redis. Accept cold starts and label the demo's operating window. A continuously hosted monitoring service has no verified zero-cost configuration.

## Interactive dashboard and Pulse Lab on Cloudflare Pages Free

The existing `pulse-monitor` Direct Upload project serves the browser-only dashboard at its root and Pulse Lab at `/how-it-works`. Monitors, checks, incidents, and notifications are simulated. Session storage keeps edits in the current tab, and reset restores the fictional starting state. The Lab runs its own six independent scenarios. [Public dashboard](https://pulse-monitor-blr.pages.dev/) · [Public Lab](https://pulse-monitor-blr.pages.dev/how-it-works)

Build and preview the dashboard demo from the repository root in PowerShell. The normal full-stack build is `frontend/dist`; the independent Lab-only build remains `frontend/dist-lab`.

```powershell
npm.cmd run build:demo --workspace frontend
Get-ChildItem .\frontend\dist-demo -Recurse -Force -File
npm.cmd run preview:demo --workspace frontend
```

The upload folder is `frontend/dist-demo`. The preview is available on loopback port 4175. Cloudflare Pages serves `index.html` for app routes because the static output has no top-level `404.html`. [Local dashboard demo](http://127.0.0.1:4175/) · [Cloudflare Pages serving behavior](https://developers.cloudflare.com/pages/configuration/serving-pages/)

Verify the target project and rollback deployment first. Run Wrangler from an empty working directory and verify the preview URL before publishing the identical audited folder to `main`. The `--force` option in Wrangler 4.172.1 explicitly selects Pages. [Cloudflare Pages Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/)

```powershell
$pulseDemo = (Resolve-Path -LiteralPath 'frontend/dist-demo').Path
$pulseUploadDirectory = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ("pulse-pages-" + [guid]::NewGuid()))
Push-Location -LiteralPath $pulseUploadDirectory.FullName
npx.cmd --yes --prefer-offline wrangler@4.172.1 pages deploy $pulseDemo --project-name pulse-monitor --branch dashboard-preview --force
# After verifying the preview, deploy the same audited folder.
npx.cmd --yes --prefer-offline wrangler@4.172.1 pages deploy $pulseDemo --project-name pulse-monitor --branch main --force
Pop-Location
```

The verified preview and production release served the same audited 13 files totaling 766,854 bytes. Browser verification exercised the outage and recovery cycle, direct Lab navigation and reload, and all six scenarios. The application made no requests to a backend or external origin. [Verified preview](https://88902c7c.pulse-monitor-blr.pages.dev/)

Production deployment `c02d6f90-a74b-4677-801f-3eff150c0d36` is on `main`. The previous Lab-only production deployment `12be3c18-3c44-4404-a7a3-3bfc7b454f88` remains available in the project's deployment history. Use Cloudflare Pages' rollback control for that deployment if needed. [Retained Lab deployment](https://12be3c18.pulse-monitor-blr.pages.dev/) · [Cloudflare Pages rollbacks](https://developers.cloudflare.com/pages/configuration/rollbacks/)

## Hosting options

| Option | Fit for Pulse |
| --- | --- |
| Existing Windows host, WSL2 Redis and Neon Free | Recommended for a private walkthrough or screen share. Run the existing frontend, API, scheduler and workers during the session. The loopback simulator and local SMTP capture can demonstrate incidents and notifications without external probes or mail. Use isolated demo data and keep usage inside Neon Free allowances. [Neon plans](https://neon.com/docs/introduction/plans) |
| Render Free web service and a static site | Candidate for an HTTP or static preview. The free web service sleeps after 15 minutes without inbound traffic and can take about a minute to wake. Dedicated background workers have no Free instance option, and Render cron jobs have a monthly minimum charge. Free Key Value loses all queue data on restart. Render supports SSE on web services, but the private, same-origin Pulse flow and reconnect behavior need validation. Free web services share 750 instance hours per workspace per month. Render may charge for excess bandwidth or build minutes if a payment method is on file. Treat quota suspension as acceptable and use only options that cannot incur charges. [Render Free](https://render.com/docs/free) · [Cron pricing](https://render.com/docs/cronjobs) · [SSE support](https://render.com/hosting/apis) |
| Upstash Redis Free | Candidate Redis component for a short session. Pulse needs the TLS Redis protocol endpoint for `ioredis`, including BullMQ's blocking worker connections and Lua commands. Upstash documents BullMQ support and warns that even idle workers consume commands. Free currently includes 500,000 commands per month. Verify command count during an idle and a working session, connection limits, no eviction of queue keys and recovery on restart before considering it. [BullMQ integration](https://upstash.com/docs/redis/integrations/bullmq) · [Redis pricing](https://upstash.com/pricing/redis) · [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production) |
| OCI Always Free VM | Conditional fit for the existing separate processes and private Redis on one host. Verify eligible compute, storage, network, and an HTTPS origin without a paid domain or service. Free shapes depend on home-region capacity, and idle instances may be reclaimed. Require a genuinely free account and resources under the Always Free allowances, independent of trial credits. Availability and operational fit are unverified. [Always Free resources](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) |

Neon Free currently includes 100 CU-hours and 5 GB of public transfer per project per month, plus a 1 GB per-project storage cap. Idle compute can scale to zero. Compute or transfer exhaustion can suspend service until the quota resets, and storage exhaustion can block writes. A running scheduler and open SSE sessions issue recurring queries that can keep compute awake. Stop background processes and close dashboard tabs between demos. Allow quotas to stop a demo rather than upgrading or relying on expiring credits. [Neon plans and quota behavior](https://neon.com/docs/introduction/plans)

## Runtime compatibility

| Component | Readiness check |
| --- | --- |
| Dashboard and API | The frontend uses relative REST and SSE URLs. The Vite development server proxies `/api` and `/health`; the Express entry point serves the API and health only. A hosted route or reverse proxy must serve `frontend/dist` and forward `/api` on the same HTTPS origin. Production auth expects the exact HTTPS `APP_ORIGIN` and sets secure cookies. A separate free static preview can show screenshots and benchmark evidence. The current dashboard requires its API to show live data. |
| SSE | `/api/v1/events` is cookie-authenticated and streams owner-scoped invalidations. Pulse sends heartbeats every 15 seconds and polls for committed changes every two seconds while clients are connected. Verify proxy buffering, idle and hard request timeouts, reconnect and refetch after a restart, and stream closure on logout. Published provider streaming support alone leaves these Pulse checks open. |
| Scheduler and check worker | Both are long-lived Node processes. The scheduler ticks after the previous tick settles and uses a 500 ms default delay. The worker blocks on Redis and consumes jobs independently of browser traffic. A sleeping HTTP host or request-only function cannot guarantee this behavior. A free cron invocation cannot preserve the 5/30/60-second base cadence, pending slots, and recovery behavior. In demo mode monitoring pauses when the processes are off. Restart reconciles missed or expired work under the existing GAP rules. |
| BullMQ and Redis | Check TCP/TLS, Lua scripts, blocking commands, reconnect, job-state lookup, queue lock renewal, no-eviction policy and persistence. Redis loss can erase queued work even while PostgreSQL retains durable slots, results and incidents. Test recovery for a lost publication and an expired worker, including fencing of stale attempts and duplicate writes. Keep Redis private and away from unrelated keys. [BullMQ connections](https://docs.bullmq.io/guide/connections) · [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production) |
| Database isolation | The current application pool and migration command use the development target. Database validation requires *both* `DATABASE_URL` for direct Neon `pulse_dev` and `TEST_DATABASE_URL` for `pulse_test` on a different endpoint, with TLS verification. A dedicated hosted deployment target without development or test credentials is an outstanding configuration gap. Keep the guard intact and settle environment isolation before any hosted migration. |
| Email and simulator | The email worker entry point permits only development mode and loopback `SMTP_HOST`; production rejects `SIMULATOR_ORIGIN`. Demonstrate both locally. A hosted assessment can omit email and simulator, with notifications disabled for the demo monitors and any targets explicitly approved. Keep the existing target restrictions and simulator controls private. |

Repository references include the [API entry point](../backend/src/server.ts), [SSE implementation](../backend/src/modules/events/stream.ts), [scheduler](../backend/src/scheduler.ts), [queue configuration](../backend/src/queues/index.ts) and [environment guards](../backend/src/config/env.ts).

## Checklist for a future authorized hosted demo

1. **Confirm zero-cost and access controls.** Check billing, resource eligibility and quota alerts before considering provisioning. Use a private demo run with one controlled account and a bounded total workload. Pulse exposes registration, and `MONITOR_LIMIT` applies per account. A collection of accounts can exceed the total workload demonstrated by the 10-monitor traces. A public demo needs enforceable access or a global workload budget. The [Phase 11E report](benchmarks/phase-11e.md) shows zero Critical monitors served at 100 monitors in both arms.
2. **Prepare a reproducible build.** The backend and frontend workspace `build` scripts produce `backend/dist` and `frontend/dist`. With the repository's workspace install, the existing compiled entry points are `npm run start --workspace backend` for the API and `node backend/dist/scheduler.js` and `node backend/dist/workers/check-worker.js` for the independent processes, with the latter two commands relative to the repository root. `node backend/dist/workers/email-worker.js` is the development-only mail entry point. Keep the matching migration files and lockfile with the release. The current `npm run db:migrate --workspace backend` target is guarded development, pending hosted database configuration.
3. **Configure explicitly.** API settings include `NODE_ENV`, `PORT`, `APP_ORIGIN`, `JWT_SECRET`, `JWT_TTL_SECONDS`, `ALLOWED_MONITOR_ORIGINS`, `MONITOR_LIMIT` and `MANUAL_CHECK_LIMIT_PER_MINUTE`. Scheduler and check worker settings include `REDIS_URL`, `SCHEDULER_TICK_MS`, `PRIORITY_AGING_MS`, `CHECK_RATE_PER_SECOND`, `CHECK_LEASE_MS` and `CHECK_CONCURRENCY`, consumed according to role. Local demonstration also uses `SIMULATOR_ORIGIN`, `SIMULATOR_PORT`, `SMTP_HOST`, `SMTP_PORT` and `MAIL_FROM`. Keep credentials in the process environment or private secret store. Keep secrets out of static build output and logs.
4. **Verify cold start and useful work separately.** Check `/health` for API liveness. Then verify authenticated reads and same-origin writes, one on-time scheduled result, lease and publication recovery, and an SSE update and reconnect without a page reload. Record database wake-up separately from API wake-up. A healthy API can coexist with unavailable PostgreSQL, a stopped scheduler or stalled workers. Track last persisted observation, overdue and GAP counts, queue backlog, process exit and quota usage.
5. **End the session cleanly.** Stop new work by stopping the scheduler, then stop the workers with their existing graceful shutdown and close API streams and the API. Check the demo-owned pending work and expected gap or recovery behavior on restart. Keep an export of demo data before quota exhaustion if retention matters, verify that it can be restored, and retain the previous application build for rollback. Run schema changes as a separate, explicit step after database isolation is resolved. Check schema compatibility before rolling back application code.

Cloud networking, streaming, restart recovery, usage and access controls remain unverified for a hosted full stack.
