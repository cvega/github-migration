# Repository scripts

Run TypeScript scripts with Bun. Use the entries in [package.json](../package.json) and the [development guide](../docs/development.md#quality-gates) for verification.

## Directory Map

| Path | Responsibility |
|---|---|
| [`auth/`](auth/) | Administrative recovery commands, including password reset. |
| [`checks/`](checks/) | Coverage, dependency, architecture, workflow, runtime, and mutation policy gates. |
| [`docs/`](docs/) | Generated semantic documentation and source-derived documentation checks. |
| [`fixtures/`](fixtures/) | Development and Playwright SQLite datasets. |
| [`packaging/`](packaging/) | Icon generation, production build patching, bundle budgets, and container smoke tests. |
| [`providers/`](providers/) | Manual GitLab and Bitbucket Server integration harnesses, and the opt-in [cloud fixture recorder](providers/cloud-fixtures/README.md). |
| [`release/`](release/) | Version and changelog preparation. |
| [`tsconfig.json`](tsconfig.json) | TypeScript configuration for repository scripts. |

## Commands That Modify State

Review these commands before running them:

| Command | Effect |
|---|---|
| `bun run seed` | Adds or replaces development fixture records in `data/gh-migrate.db`. |
| `bun scripts/fixtures/seed-e2e.ts` | Deletes and recreates the `.e2e-data` directory. |
| `bun scripts/packaging/generate-icons.ts` | Rewrites `src/lib/icons.generated.ts`. |
| `bun scripts/packaging/generate-gitlab-metrics.ts` | Rewrites the `*.generated.ts` GitLab metric module lists. |
| `bun run docs:sync` | Rewrites generated sections in `docs/architecture.md`. |
| `bun run release:prep` | Updates the package version and `CHANGELOG.md`; it does not commit, tag, or push. |
| `bun run auth:reset --username <name>` | Resets an administrator password and revokes that user's sessions. |
| `bun scripts/providers/gitlab.ts` | Creates, seeds, tests, and removes the local GitLab provider environment. |
| `bun scripts/providers/bitbucket.ts` | Creates, seeds, tests, and removes the local Bitbucket provider environment. |
| `bun scripts/providers/record-cloud-fixtures.ts` | With `--authorized` and credentials exported, reads GitLab.com or Bitbucket Cloud and writes one sanitized fixture file. |

Provider harnesses require a working Compose implementation. They detect
`docker compose`, `podman-compose`, or `docker-compose`, redact known secrets
from output, and enforce startup and command timeouts. Their supported
subcommands are `config`, `up`, `ready`, `seed`, `test`, `diagnostics`, `down`,
and `run`; omitting a subcommand selects `run`.

## Changing automation

Expose user-facing commands in `package.json` and release-critical checks in `gates.ts`. Keep entry points small, inputs deterministic, exit codes explicit and machine-readable metrics stable. Update the owning workflow for CI, image, mutation or release changes and run `bun run verify`.
