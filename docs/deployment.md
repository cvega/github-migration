# Deployment

Production runs one dashboard and one profile analyzer from the same revision.
They share SQLite in `/data`; never run a second of either. Variables are in
[Configuration](configuration.md).

## First Start

For **Bitbucket Data Center → GHES**, follow the
[one-repository pilot](bitbucket-datacenter-to-ghes.md). Otherwise:

```bash
umask 077
test ! -e .env && cp .env.example .env
```

For a shared deployment, set `GH_MIGRATE_ALLOW_UNAUTHENTICATED=false`, both
bootstrap login values, and the browser-visible `ORIGIN` before starting:

```bash
docker compose up -d --build --wait
curl --fail http://127.0.0.1:3000/api/ready
```

After the first administrator signs in, remove the bootstrap values and run
`docker compose up -d --wait` while idle (`restart` does not reload `.env`).
Compose publishes on `127.0.0.1:3000`; set `GH_MIGRATE_PUBLISH_HOST=0.0.0.0` only
behind a firewall or reverse proxy. If no administrator can sign in, stop the
dashboard and run `bun run auth:reset --username <administrator>`.

For an audited build, pin both images by digest from one revision, never
`latest`. Releases publish only the dashboard image
(`ghcr.io/cvega/github-migration`), so set `GH_MIGRATE_IMAGE` to its release
digest. Build the analyzer from a checkout of the same tag and push it to your
registry, then use the pushed digest for `GH_MIGRATE_ANALYZER_IMAGE`:

```bash
docker build --target profile-analyzer -t <registry>/gh-migrate-profile-analyzer:<tag> .
docker push <registry>/gh-migrate-profile-analyzer:<tag>
docker image inspect --format '{{index .RepoDigests 0}}' <registry>/gh-migrate-profile-analyzer:<tag>
```

### Compose file layout

Run Compose from the checkout root with [docker-compose.yml](../docker-compose.yml)
first in `COMPOSE_FILE`. The base stack has no container runtime socket. Add an
exporter override only for routes that use one (GitLab or Bitbucket Data Center
to GHES):

| Directory | Exporter override | Local test-network override |
|---|---|---|
| [deploy/bitbucket/](../deploy/bitbucket/) | [compose.bitbucket-exporter.yml](../deploy/bitbucket/compose.bitbucket-exporter.yml) | [compose.bitbucket-local.yml](../deploy/bitbucket/compose.bitbucket-local.yml) |
| [deploy/gitlab/](../deploy/gitlab/) | [compose.gitlab-exporter.yml](../deploy/gitlab/compose.gitlab-exporter.yml) | [compose.gitlab-local.yml](../deploy/gitlab/compose.gitlab-local.yml) |

For example,
`COMPOSE_FILE=docker-compose.yml:deploy/gitlab/compose.gitlab-exporter.yml`.
The exporter override mounts the Docker socket in the dashboard, making dashboard
access privileged on that host. The `-local` override only joins a test source's
network. Build exporters with the
[build helper](configuration.md#build-from-a-private-release-path) and run
`docker compose config --quiet` after changing files.

## Volumes

- `/data`: SQLite and WAL files, password hashes, sessions, audit events and
  the instance lock. Protect backups as authentication data.
- `/archives`: transient source exports, shared with exporter containers.
- `/analysis`: analyzer-only mirrors and tool workspaces. Never back it up or
  share it; interrupted work is reclaimed and cloned again.

Back up SQLite with an online backup, a WAL-aware snapshot or the snapshot below;
copying only the database file while running can lose committed transactions.
Keep `DATA_DIR` on storage with reliable POSIX locking.

## Repository Analysis

Operators start analysis from a completed **GitHub** profile. The analyzer
mirrors each selected non-empty repository and records Git and Git LFS evidence
without downloading LFS payloads. It never runs in the dashboard.

- **Credentials.** The source App installation, or `GH_SOURCE_PAT` without one;
  give it the dashboard's source settings. Request-scoped credentials are never
  used. A job fails if the repository left the configured source or scope.
- **One repository at a time**, with a six-hour limit per Git command.
- **Sizing.** Each job needs about twice the API-reported size plus 1 GiB, while
  keeping the greater of 5 GiB or 10% of `/analysis` free, and staying under
  `ANALYSIS_WORKSPACE_LIMIT_BYTES` when set. A job that does not fit fails with
  `insufficient_workspace`; free space or enlarge the volume, then retry it from
  the profile page. Leave headroom: the API size is an estimate.
- **Cleanup.** Each attempt uses `/analysis/<analysisRunId>/<repoId>/<attempt>/`
  and deletes it when the attempt ends.

## Promotion And Rollback

Pin the previous and candidate dashboard **and analyzer** images by digest.
Close admission, drain active jobs, and resolve **Needs review** first. Record
image digests, volume names, Compose overrides and protected configuration with
the snapshot. Stop both services; a health probe is not a quiescence check. From
the repository root:

```bash
set -eu
umask 077
backup="$PWD/backups/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$PWD/backups"
mkdir "$backup"
helper="$PWD/scripts/packaging/volume-snapshot.sh"
docker compose stop gh-migrate profile-analyzer
docker compose run --rm --no-deps --entrypoint sh \
	-v "$helper:/snapshot.sh:ro" -v "$backup:/backup" gh-migrate \
	/snapshot.sh backup /backup/snapshot /data /archives
```

Switch both image variables to the candidate and run
`docker compose up -d --no-build --wait`. Keep admission closed while checking
readiness. Store the snapshot outside the live volumes.

**Rollback is a switch, not an overwrite.** Stop both candidate services and keep
their volumes. With the candidate volumes still active, compare current jobs and
GHES checkpoints with the backup. If history changed, an exporter is running,
the target has unaccounted work, or users, grants or configuration changed,
stop and reconcile against the candidate and providers first. Never rerun a
migration just because the backup lacks it.

```bash
set -eu
: "${backup:?Set the trusted backup directory}" "${previous_image:?Set recorded dashboard digest}" \
  "${previous_analyzer_image:?Set recorded analyzer digest}"
helper="$PWD/scripts/packaging/volume-snapshot.sh"
docker compose stop gh-migrate profile-analyzer
docker compose run --rm --no-deps --entrypoint sh \
	-v "$helper:/snapshot.sh:ro" -v "$backup:/backup:ro" gh-migrate \
	/snapshot.sh check-current /backup/snapshot /data

# Unique new volumes for this restore; never pass current volume names.
restore="gh-migrate-restore-$(date -u +%Y%m%dT%H%M%SZ)"
export GH_MIGRATE_DATA_VOLUME="$restore-data" EXPORTER_ARCHIVE_VOLUME="$restore-archives"
export GH_MIGRATE_ANALYSIS_VOLUME="$restore-analysis"
export GH_MIGRATE_IMAGE="$previous_image" GH_MIGRATE_ANALYZER_IMAGE="$previous_analyzer_image"
docker compose run --rm --no-deps --entrypoint sh \
	-v "$helper:/snapshot.sh:ro" -v "$backup:/backup:ro" gh-migrate \
	/snapshot.sh restore /backup/snapshot /data /archives
# Only after checks pass and outstanding remote work has been reconciled:
docker compose up -d --no-build --wait
curl --fail http://127.0.0.1:3000/api/ready
```

Persist the selected images, volume names and overrides before reopening
traffic, and confirm both services and exporters use the restored volumes. Keep
the candidate volumes until rollback is verified. If a check fails, leave
workers stopped and do not clear or reuse either set.

## Runtime Security

Keep credentials in the deployment secret store and pin every SSH host key by
SHA-256 fingerprint. Restrict the runtime socket and exporter images, keep the
default dropped capabilities and exporter limits, and keep archives off shared
untrusted storage.

## Probes And Shutdown

Use `/api/health` for dashboard liveness and `/api/ready` for readiness; ready
means schema setup and recovery finished and SQLite is writable. Watch the
analyzer with `docker compose ps profile-analyzer`. Its image health check calls
a loopback listener on `ANALYSIS_HEALTH_PORT` (3001) every 15 seconds and marks
it unhealthy after three failures.

The analyzer is healthy after an empty queue poll (30-second deadline) or phase
progress; preparation and cleanup have 15 minutes, clone and inspection six hours
plus one minute, so a stalled phase turns unhealthy even while the process
responds. See [Troubleshooting](troubleshooting.md#repository-analysis-does-not-advance).

Stop with `SIGTERM`. The dashboard stops accepting work, records active
migration and profile state, and releases the lock. The analyzer finishes its
current Git command, cleans that workspace and exits; an expired lease after an
ungraceful exit lets the job be claimed again.
