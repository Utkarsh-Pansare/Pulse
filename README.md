# Pulse — Adaptive API Monitoring & Incident Management Platform

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-20232A?logo=react&logoColor=61DAFB)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-DC382D?logo=redis&logoColor=white)

Pulse watches approved HTTP endpoints and turns check results into incident timelines, latency charts, and alerts. A sign-in outage needs faster confirmation than a failure on a rarely used reporting endpoint. Pulse compares fixed, priority, and adaptive schedules to see where fewer probes save work and where they miss failures.

**[Open the interactive dashboard](https://pulse-monitor-blr.pages.dev/) · [Explore Pulse Lab](https://pulse-monitor-blr.pages.dev/how-it-works)**

The public demo runs entirely in your browser. It starts with ten fictional monitors and lets you simulate an outage, follow recovery, and inspect simulated notifications. The full-stack app runs locally with authentication, scheduled HTTP checks, PostgreSQL, Redis, and an optional local SMTP inbox.

![Dark-mode Pulse dashboard with fictional monitor health, percentile charts, and an open incident](docs/images/dashboard.jpg)

## What Pulse does

- Manage monitors with owner-scoped access. Create, edit, pause, resume, and archive approved targets. Run a manual check without changing scheduled statistics.
- Track health and coverage separately. Review check success, latency percentiles, missed observations, and incident timelines over selectable time windows.
- Confirm outages and recovery across consecutive scheduled observations. Deliver email independently through a retryable queue and refresh the dashboard over Server-Sent Events.
- Replay six failure scenarios in Pulse Lab, including worker loss, queue loss, latency degradation, and email retry.

| Area | Stack |
| --- | --- |
| Dashboard | React, TypeScript, Vite, Tailwind CSS, Recharts |
| API | Node.js, Express, REST, cookie-based JWT sessions, SSE |
| Persistence and jobs | Neon PostgreSQL, SQL migrations, Redis, BullMQ |
| Verification | Vitest, Supertest, deterministic simulator and benchmark harness |

## How it works

```mermaid
flowchart LR
    UI["React dashboard"] -->|REST| API["Express API"]
    API -->|Owner-scoped SSE refresh| UI
    API --> DB[("PostgreSQL")]
    S["Scheduler"] -->|Reserve due work| DB
    S -->|Publish after commit| Q[("Redis / BullMQ")]
    Q -->|Check jobs| W["Check worker"]
    Q -->|Notification jobs| E["Email worker"]
    W -->|Bounded GET| T["Approved endpoint or simulator"]
    W -->|Observation and incident transaction| DB
    E -->|Attempt and delivery state| DB
    E -->|SMTP| M["Local capture inbox"]
```

**Scheduling.** Critical, Standard, and Low monitors start at 5, 30, and 60 seconds. Priority and Adaptive age waiting monitors at selection time to reduce starvation. Adaptive stretches eligible intervals after ten healthy checks. Failures get a confirmation check, and incidents use normal intervals.

**Queue recovery.** PostgreSQL owns one pending or running slot per monitor. The scheduler commits the slot before publishing a BullMQ job and preserves a live attempt until it expires. A worker claims the current run with a lease and execution token. Revision and token checks reject stale results, and the unique run ID prevents a replay from applying twice. Expired work can be reclaimed or recorded as a coverage gap.

**Incidents.** One failure marks a monitor Suspected. A second consecutive failure confirms Down and opens one incident. The first successful observation starts recovery. The next resolves that incident. The worker commits the observation, state transition, and pending alert together. The email worker retries separately, and the API uses SSE to tell the owner’s dashboard when to refetch.

**Data model.** PostgreSQL stores users, monitors, current run slots, check results, incidents, incident events, and notification attempts. The schema enforces one open incident per monitor and one notification per incident transition.

<details>
<summary>See Pulse Lab during an outage</summary>

![Pulse Lab showing the system path and the second simulated failure that confirms an outage](docs/images/pulse-lab.jpg)

</details>

[Monitor analytics screenshot](docs/images/monitor-analytics.jpg) · [Incident timeline screenshot](docs/images/incident-timeline.jpg)

## Measured results

| Experiment | Result | Trade-off |
| --- | --- | --- |
| Seeded 100-monitor offline model | Adaptive reduced probe starts by **34.21%** with healthy endpoints and **32.44%** with injected outages, compared with Priority. | Adaptive missed more short outages. [Offline report](docs/benchmarks/phase-11a.md) |
| Separate controlled live pipeline | **20/20** sustained Critical outages detected, with a **13.673 s** p95 upper bound to committed incident visibility. | The observer polled PostgreSQL, so visibility provides an upper bound on commit latency. [Live report](docs/benchmarks/phase-11b.md) |
| Matched overloaded live traces | Preserving valid queued attempts increased completed checks from **2 to 84** and reduced superseded deliveries from **119 to 0**. | **122** pre-probe gaps remained and p95 queue wait increased. [Before-and-after report](docs/benchmarks/phase-11d.md) |

Ranked queue ordering stayed benchmark-only. It failed to restore Critical coverage in the 100-monitor case and introduced 15 Low-priority gaps. These are bounded experiments. Sustainable capacity and the source of the remaining reservation losses are still open questions. [Scheduling diagnostics](docs/benchmarks/phase-11c.md) · [Queue ordering experiment](docs/benchmarks/phase-11e.md)

## Run locally

Use Node.js 22 and npm. Run commands from the repository root. On Windows, use `npm.cmd` if PowerShell blocks the npm script shim.

```sh
npm ci
npm run build:demo --workspace frontend
npm run preview:demo --workspace frontend
```

The browser-only demo opens at [127.0.0.1:4175](http://127.0.0.1:4175/) and needs no database or Redis.

For the full stack, copy `.env.example` to `.env`. Set `DATABASE_URL` and `TEST_DATABASE_URL` to direct TLS URLs for separate Neon endpoints and the `pulse_dev` and `pulse_test` databases. Set `JWT_SECRET` to 32 random bytes encoded as hex. Keep `APP_ORIGIN` aligned with the frontend and run Redis locally using DB 0 for development and DB 1 for tests. Configure approved origins or explicitly enable the loopback simulator. The optional email worker uses a local SMTP capture inbox. [Environment variables](docs/STRUCTURE.md#4-environment-contract) · [Database isolation](docs/DATABASE.md)

```sh
npm run db:migrate --workspace backend
```

Start each process in a separate terminal as needed.

| Process | Command |
| --- | --- |
| API | `npm run dev:api --workspace backend` |
| Scheduler | `npm run dev:scheduler --workspace backend` |
| Check worker | `npm run dev:checks --workspace backend` |
| Frontend | `npm run dev --workspace frontend` |
| Optional simulator | `npm run dev --workspace simulator` |
| Optional email worker | `npm run dev:email --workspace backend` |

### Testing

```sh
npm test --workspace backend
npm test --workspace frontend
npm test --workspace simulator
npm run bench:test --workspace backend
```

Run the integration suites sequentially with the isolated test database and Redis configuration.

```sh
npm run test:db --workspace backend
npm run test:pipeline --workspace backend
```

## Repository guide

| Path | Contents |
| --- | --- |
| `backend/` | REST API, scheduler, check and email workers, migrations, tests, and benchmark harness |
| `frontend/` | Authenticated dashboard, browser-only demo, and standalone Pulse Lab |
| `simulator/` | Controlled HTTP failure and recovery scenarios |
| `docs/` | Architecture, contracts, setup guides, screenshots, and benchmark evidence |

Pulse uses a single monitoring location and an approved-target policy. An SMTP acceptance followed by a crash before the delivery record commits can produce a duplicate. Future work includes measuring sustained capacity and reducing pre-queue reservation loss under contention.

[Architecture](docs/ARCHITECTURE.md) · [API contract](docs/API.md) · [Database design](docs/DATABASE.md) · [Requirements](docs/REQUIREMENTS.md) · [Repository conventions](docs/STRUCTURE.md) · [Deployment](docs/DEPLOYMENT.md)
