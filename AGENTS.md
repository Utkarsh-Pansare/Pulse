# Pulse — Codex instructions

These rules apply throughout the repository. Pulse monitors approved HTTP endpoints, adapts check frequency and records incidents. Keep changes small enough to implement, test and hand off in one session.

## Start each session

1. Read root `PROGRESS.md` and the assigned `docs/implementation/PHASE-NN.md`. Check prerequisites against the actual files and current changes. Preserve unrelated work.
2. Read the phase’s referenced sections and inspect the code you will touch. Use the table below for additional context. Avoid loading the entire project history.
3. Confirm the objective, exact create/modify paths, shared contracts, **Out of Scope**, **Done** checks and handoff. For documentation-only tasks, edit only the requested documents. Do not start coding from the roadmap or a context document alone.

| Decision | Source |
|---|---|
| Product and MVP limits | `docs/PROJECT.md` |
| Behavior, thresholds and acceptance tests | `docs/REQUIREMENTS.md` |
| Process boundaries, retries and transactions | `docs/ARCHITECTURE.md` |
| Tables, constraints and migrations | `docs/DATABASE.md` |
| Methods, payloads, errors and SSE | `docs/API.md` |
| Paths, scripts, environment keys and queues | `docs/STRUCTURE.md` |

## Development environment

- Windows and npm, no Docker Desktop. Neon development uses DATABASE_URL (pulse_dev). Database tests and benchmarks use only TEST_DATABASE_URL (pulse_test) on a different Neon project. Follow the guards in docs/DATABASE.md. Never print, request in chat, commit or overwrite private connection strings.
- Missing Neon credentials block database checks only. Run independent checks and report what remains. Add native WSL2 Redis in Phase 05. Container verification belongs to Phase 12 on CI or a remote host.

## Work within one phase

- Implement the assigned outcome only. Respect its file list and exclusions. Update `PROGRESS.md` for every implementation handoff. Avoid unrelated refactors, formatting churn, speculative helpers, empty folders and future-phase stubs.
- If a prerequisite is missing or two contracts disagree, check the relevant source and existing tests. Continue independent work. If a decision is still needed, identify the precise conflict and the smallest change needed. Never silently change a shared contract.
- Prefer straightforward TypeScript, descriptive names, short functions and explicit error handling. Comment only non-obvious decisions such as stale-result protection. Avoid generic repositories, redundant wrapper layers and new services.
- Use npm workspaces and the root lockfile. Reuse existing dependencies. Add a package only when the phase needs it, in the importing workspace. Record the reason and lockfile change. Keep configuration in the documented environment contract.
- Follow existing conventions for file placement and scripts. Introduce only phase-owned scripts and configuration. Keep examples free of credentials. Never commit secrets, database volumes, build artifacts or raw benchmark runs.

## Preserve these invariants

- Authenticate private routes and scope queries, nested resources and SSE to the owner. Enforce approved destinations before connecting. Disable redirects. Keep simulator controls local.
- PostgreSQL owns durable state. Use parameterized SQL, forward-only migrations and one checked-out client per transaction. Never hold database locks during HTTP, Redis or email calls.
- Claim one slot per monitor. Validate revision, run ID and lease token before applying results. Replays cannot advance streaks twice. Commit state and pending alerts before acknowledging jobs or publishing updates.
- Keep manual checks separate from scheduled statistics and incident logic. Treat missed observations as coverage gaps. Never turn a worker crash into an endpoint failure.
- Apply these rules when the relevant component is in scope. They do not authorize building later features.

## Verify and hand off

1. Add or update focused tests for changed behavior. Run the phase’s **Done** commands from the repository root and relevant existing checks. Use disposable test data and controlled targets. Never run destructive checks against development or production data.
2. Review the resulting diff, including untracked files. Fix regressions within scope. Mark a phase complete only when its required checks pass. Report failed, blocked or unrun checks accurately. Keep performance targets separate from measured results.
3. Update `PROGRESS.md` briefly with the phase ID and status, working changes, migration or configuration changes, exact commands and outcomes, outstanding blockers and next action. If incomplete, identify the first unfinished task in this phase.
4. End with a concise summary of changes, verification and remaining issues. Stop at the phase boundary. Do not begin another phase in the same session.
