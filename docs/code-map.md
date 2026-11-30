# Code map

Where the key pieces live, so agents and new contributors can start from the
right file instead of searching. Each line names a file and what it owns.
[AGENTS.md](../AGENTS.md) has the layer rules and the sensitive-path list; this
page only says where things are. Every path here is a link, so `bun run docs:check`
fails when one moves.

## Starting, queuing and restarting runs

Every run starts, resumes and restarts through one entry point. Nothing else
constructs an executor.

| File | Owns |
|---|---|
| [`migrate/manager.ts`](../src/lib/server/migrate/manager.ts) | Start, cancel, restart and administrator confirm-restart |
| [`migrate/runs/dispatch-guard.ts`](../src/lib/server/migrate/runs/dispatch-guard.ts) | `guardDispatch`: the only path to an executor. Resolves the destination and refuses unsafe fresh starts |
| [`migrate/runs/queue.ts`](../src/lib/server/migrate/runs/queue.ts) | Shared queue: capacity, claims, GHES serialization, drain and launch |
| [`migrate/runs/recovery.ts`](../src/lib/server/migrate/runs/recovery.ts) | Resuming recovered runs after startup |
| [`migrate/runs/startup-recovery.ts`](../src/lib/server/migrate/runs/startup-recovery.ts) | Startup recovery and its saved-destination checks: fails local interruptions, quarantines uncertain remote writes |
| [`migrate/runs/active.ts`](../src/lib/server/migrate/runs/active.ts), [`finish.ts`](../src/lib/server/migrate/runs/finish.ts), [`retirement.ts`](../src/lib/server/migrate/runs/retirement.ts) | Live run registry, settling a finished run, and shutdown or reload aborts that must not cancel remote work |
| [`migrate/runs/events.ts`](../src/lib/server/migrate/runs/events.ts) | Run events and the event stream |

The [run lifecycle diagram](architecture.md#run-lifecycle) shows every state, each transition's owning function and file, and where a run lands in Needs review.

## Safety lists

Each list has a completeness test, so a new step, field or route fails a test
until it is classified here.

| File | Owns |
|---|---|
| [`migrate/database/remote-write-steps.ts`](../src/lib/server/migrate/database/remote-write-steps.ts) | Every pipeline step and GHES phase, classified as local, resumable export, or needs review |
| [`migrate/saved-destination.ts`](../src/lib/server/migrate/saved-destination.ts) | Every stored destination field, and the resolver that checks a run's destination before dispatch |
| [`migrate/runs/dispatch-guard.test.ts`](../src/lib/server/migrate/runs/dispatch-guard.test.ts) | Enforces the single entry point and interruption cases for every supported route |

## Routes and executors

| File | Owns |
|---|---|
| [`source-provider.ts`](../src/lib/source-provider.ts) | Which executor serves each source and target |
| [`migration-target.ts`](../src/lib/migration-target.ts) | Target platforms and the notice for unverified routes |
| [`source/editions.ts`](../src/lib/source/editions.ts) | Source editions (cloud and self-hosted) and URL matching |
| [`migrate/executors/registry.ts`](../src/lib/server/migrate/executors/registry.ts) | Maps executor IDs to run and resume functions |
| [`application/capabilities.ts`](../src/lib/server/application/capabilities.ts) | Whether a route is configured and ready |
| [`application/migration-policy.ts`](../src/lib/server/application/migration-policy.ts) | Admission: request parsing, auth, credential scope |
| [Route matrix](route-matrix.md) | What each route supports today and how well it is tested |

| Route | Executor |
|---|---|
| GitHub.com, GHE.com or GHES → GHEC | [`github-to-ghec.ts`](../src/lib/server/migrate/executors/github-to-ghec.ts), with GHES archive exports in [`github/exports.ts`](../src/lib/server/migrate/github/exports.ts) |
| GitLab → GHEC | [`gitlab-to-ghec.ts`](../src/lib/server/migrate/executors/gitlab-to-ghec.ts) |
| Bitbucket Data Center → GHEC | [`bitbucket-to-ghec.ts`](../src/lib/server/migrate/executors/bitbucket-to-ghec.ts) |
| Bitbucket Cloud → GHEC | [`bitbucket-cloud-to-ghec.ts`](../src/lib/server/migrate/executors/bitbucket-cloud-to-ghec.ts), archive built by [`source/bitbucket/cloud-archive.ts`](../src/lib/server/source/bitbucket/cloud-archive.ts) |
| GitLab → GHES | [`gitlab-to-ghes.ts`](../src/lib/server/migrate/executors/gitlab-to-ghes.ts) |
| Bitbucket Data Center → GHES | [`bitbucket-to-ghes.ts`](../src/lib/server/migrate/executors/bitbucket-to-ghes.ts) |

Shared by the GHEC executors:

| File | Owns |
|---|---|
| [`executors/native-to-ghec.ts`](../src/lib/server/migrate/executors/native-to-ghec.ts) | Source export, archive upload and import for GitLab and Bitbucket |
| [`executors/archive-to-ghec.ts`](../src/lib/server/migrate/executors/archive-to-ghec.ts) | Archive import and monitoring |
| [`github/migration-source.ts`](../src/lib/server/migrate/github/migration-source.ts) | Creating the GHEC migration source and submitting the import |
| [`github/upload.ts`](../src/lib/server/migrate/github/upload.ts) | Archive upload to GitHub-owned storage |
| [`github/monitor.ts`](../src/lib/server/migrate/github/monitor.ts) | Polling a submitted import |

Shared by the GHES executors:

| File | Owns |
|---|---|
| [`ghes/import.ts`](../src/lib/server/migrate/ghes/import.ts) | The checkpointed GHES import phases |
| [`ghes/job.ts`](../src/lib/server/migrate/ghes/job.ts) | GHES phase vocabulary |
| [`ghes/ssh.ts`](../src/lib/server/migrate/ghes/ssh.ts) | SSH and `ghe-migrator` on the appliance |
| [`ghes/mapping.ts`](../src/lib/server/migrate/ghes/mapping.ts) | User mapping and audit counts |
| [`exporters/worker.ts`](../src/lib/server/migrate/exporters/worker.ts), [`docker.ts`](../src/lib/server/migrate/exporters/docker.ts) | Exporter containers for GitLab and Bitbucket |
| [`core/ghes-target.ts`](../src/lib/server/core/ghes-target.ts) | GHES target connection and execution settings |

## Sources

| File | Owns |
|---|---|
| [`application/adapters/source-providers.ts`](../src/lib/server/application/adapters/source-providers.ts) | Provider adapters: the one place provider-specific rules live |
| [`source/gitlab/`](../src/lib/server/source/gitlab) | GitLab client, pagination rules, discovery, profile metrics, archives |
| [`source/bitbucket/`](../src/lib/server/source/bitbucket) | Bitbucket Data Center and Cloud clients, discovery, archives |
| [`core/http/`](../src/lib/server/core/http) | The shared HTTP core: paging, retries, Link headers, request options, exact form text |
| [`profile/`](../src/lib/server/profile) | Profile runs, collection and analysis |

## Config, auth and errors

| File | Owns |
|---|---|
| [`core/config/index.ts`](../src/lib/server/core/config/index.ts) | Typed settings. The only reader of the environment ([`environment.ts`](../src/lib/server/core/config/environment.ts)) |
| [`core/config/catalog.ts`](../src/lib/server/core/config/catalog.ts) | Every setting's name, section and rule |
| [`core/targets.ts`](../src/lib/server/core/targets.ts) | Target profiles and target clients |
| [`core/credential-scope.ts`](../src/lib/server/core/credential-scope.ts) | Which source a credential may reach |
| [`core/auth/`](../src/lib/server/core/auth) | Users, sessions, passwords, authorization and the audit log |
| [`core/db.ts`](../src/lib/server/core/db.ts), [`retention.ts`](../src/lib/server/core/retention.ts) | SQLite store lifecycle, validated row reads, and shared history retention |
| [`application/self-service/`](../src/lib/server/application/self-service) | Grants and what each user may see and run |
| [`core/known-failure.ts`](../src/lib/server/core/known-failure.ts), [`safe-error.ts`](../src/lib/server/core/safe-error.ts) | Named failure causes and safe user-facing messages |

## Application services

Routes call these and nothing below them. Each folder holds one use case per file.

| File | Owns |
|---|---|
| [`application/migrations/`](../src/lib/server/application/migrations) | Submitting, restarting, confirming and cancelling migrations, batches, history, detail, statistics and event streams |
| [`application/profiles/`](../src/lib/server/application/profiles) | Profile queue, runs, detail, reports and events |
| [`application/identity-mappings/`](../src/lib/server/application/identity-mappings) | Mannequins, saved identity mappings and GHES user discovery |
| [`application/identity-mappings/preflight.ts`](../src/lib/server/application/identity-mappings/preflight.ts), [`preflight-conflicts.ts`](../src/lib/server/application/identity-mappings/preflight-conflicts.ts), [`preflight-decisions.ts`](../src/lib/server/application/identity-mappings/preflight-decisions.ts) | GHES name preflight: evidence groups, group approvals and single decisions |
| [`migrate/database/identity-groups.ts`](../src/lib/server/migrate/database/identity-groups.ts), [`migrate/ghes/user-export.ts`](../src/lib/server/migrate/ghes/user-export.ts) | Recorded evidence groups and approvals; the GHES user export |
| [`lib/migrate/ghes-evidence.ts`](../src/lib/migrate/ghes-evidence.ts), [`lib/source/identity-evidence.ts`](../src/lib/source/identity-evidence.ts) | Client-safe group rules and the provider-neutral evidence a collector reports |
| [`application/dashboard/`](../src/lib/server/application/dashboard) | Home page summary, status, metrics and onboarding |
| [`application/operation-result.ts`](../src/lib/server/application/operation-result.ts) | The result shape services return to routes |

## HTTP and pages

| File | Owns |
|---|---|
| [`routes/api/migrate/`](../src/routes/api/migrate) | Migration API transport: start, batches, restart, confirm-restart, events |
| [`routes/migrate/`](../src/routes/migrate) | Migration pages, including the run detail and its review dialog |
| [`routes/profile/`](../src/routes/profile) | Profile pages |
| [`hooks.server.ts`](../src/hooks.server.ts) | Request handling and dashboard startup |

## Checks and test fixtures

| File | Owns |
|---|---|
| [`scripts/gates.ts`](../scripts/gates.ts) | Every gate `bun run verify` runs |
| [`scripts/checks/`](../scripts/checks) | Boundaries, config reads, provider rules, coverage and the other checks |
| [`scripts/providers/record-cloud-fixtures.ts`](../scripts/providers/record-cloud-fixtures.ts) | Recording sanitized gitlab.com and Bitbucket Cloud responses ([guide](../scripts/providers/cloud-fixtures/README.md)) |
| [`tests/providers/`](../tests/providers) | Provider contract tests and the local GitLab and Bitbucket instances |
