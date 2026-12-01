# GitHub Migration Toolkit

[![CI](https://github.com/cvega/github-migration/actions/workflows/main.yml/badge.svg?branch=main)](https://github.com/cvega/github-migration/actions/workflows/main.yml)
[![Release](https://img.shields.io/github/v/release/cvega/github-migration)](https://github.com/cvega/github-migration/releases)
[![Coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/cvega/github-migration/badges/coverage.json)](https://github.com/cvega/github-migration/actions/workflows/main.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

A self-hosted dashboard for moving repositories from GitHub, GitLab and
Bitbucket into GitHub Enterprise. It does three things:

- **Profile.** Inventory a source before you move anything: repositories, size,
  activity, the people who worked in them, and what needs attention.
- **Map.** Decide who each source user and team is on GitHub, ahead of time, in
  one list or one CSV file.
- **Migrate.** Start one repository or a batch. It imports, or it stops before
  importing anything and tells you which mappings are missing.

## Supported routes

| Source | GitHub Enterprise Cloud | GitHub Enterprise Server |
|---|---|---|
| GitHub.com and GitHub Enterprise Server | Yes | No |
| GitLab self-managed | Yes | Yes |
| GitLab.com | Yes | Yes |
| Bitbucket Data Center | Yes | Yes |
| Bitbucket Cloud | Yes | Yes |

Every route has offline contract tests. Live end-to-end evidence differs by
route; the [route matrix](docs/route-matrix.md) lists what each one has been
verified against.

## Quick start

Run a local preview with Docker:

```bash
cp .env.example .env
docker compose up -d --build --wait
```

Open `http://localhost:3000`. The example configuration skips sign-in so you can
try it on your own machine. Before anyone else can reach the dashboard, set
`GH_MIGRATE_ALLOW_UNAUTHENTICATED=false` and choose a password in
`GH_MIGRATE_PASS`.

## Your first migration

1. **Connect** your source and destination under **Setup**.
   [Configure providers](docs/getting-started.md#configure-providers)
2. **Profile** the source and pick a repository to pilot.
   [Profile](docs/getting-started.md#profile)
3. **Map people and teams.** In **Mappings**, choose **Export people to map**,
   fill in the GitHub names, and **Import CSV**. Into GitHub Enterprise Cloud,
   people reclaim their history after the import through **Send invitations**.
   [Map identities](docs/getting-started.md#map-identities)
4. **Migrate one repository**, compare it with the source, then run the rest as
   a batch. [Migrate](docs/getting-started.md#migrate)

Moving Bitbucket Data Center to GitHub Enterprise Server needs an exporter and
appliance access first: follow the
[Bitbucket Data Center pilot](docs/bitbucket-datacenter-to-ghes.md).

## Documentation

**Run migrations**

- [Getting started](docs/getting-started.md): profile, map and migrate
- [Bitbucket Data Center → GHES pilot](docs/bitbucket-datacenter-to-ghes.md)
- [Troubleshooting](docs/troubleshooting.md)

**Host the dashboard**

- [Configuration](docs/configuration.md): every setting
- [Deployment](docs/deployment.md): containers, volumes, upgrades

**Work on the code**

- [Contributing](CONTRIBUTING.md) and [Development](docs/development.md)
- [Architecture](docs/architecture.md) and [Code map](docs/code-map.md)
- [Provider contracts](docs/provider-contracts.md) and [Route matrix](docs/route-matrix.md)
- [API reference](docs/api.md)
- [Migration Workbench design system](docs/design-system/migration-workbench.md)

## Development

```bash
bun install
bun run dev
bun run verify
```

This project is pre-1.0. An upgrade can require a fresh data directory; the
release notes say when.

## License

[MIT](LICENSE)
