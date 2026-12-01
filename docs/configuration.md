# Configuration

Every environment variable, with its default when unset. Keep secrets in the
deployment secret store. Booleans are `true` or `false`. Each setting is checked
when its feature runs, and a rejected value is reported by name and rule, never
by value. Compose and the images set `DATA_DIR=/data`, `ARCHIVE_DIR=/archives`
and `ANALYSIS_DIR=/analysis`. Installation is in [Deployment](deployment.md).

## Core

| Variable | Purpose |
|---|---|
| `DATA_DIR` | SQLite data and the exclusive instance lock. Default `./data` for the dashboard, `/data` for the analyzer |
| `GH_MIGRATE_USER` | First administrator's username, used only while no users exist. Requires `GH_MIGRATE_PASS` |
| `GH_MIGRATE_PASS` | First administrator's password (12–128 characters). Requires `GH_MIGRATE_USER` |
| `GH_MIGRATE_ALLOW_UNAUTHENTICATED` | `true` runs without login on a trusted network. Startup fails if it is `true` while users or bootstrap credentials exist |
| `GH_MIGRATE_METRICS_TOKEN` | Bearer token that enables the [metrics endpoint](api.md#prometheus-metrics); disabled when unset. No whitespace |
| `GH_ALLOW_CREDENTIAL_OVERRIDE` | Permit request-scoped GitHub credentials and source URL overrides. Default `true`; `.env.example` sets `false` |
| `MIGRATION_RETENTION_DAYS` | Age limit for terminal migration history. Default `90`; `0` disables |
| `MIGRATION_RETENTION_ROWS` | Row limit for terminal migrations. Default `100000`; `0` disables |
| `PROFILE_RETENTION_DAYS` | Age limit for terminal profile history. Default `90`; `0` disables |
| `PROFILE_RETENTION_RUNS` | Run limit for terminal profiles. Default `500`; `0` disables |

Sign-in allows five attempts per username and address, twenty per address, per
15 minutes. Retention runs at startup and skips profiles with active analysis.

## Runtime And Networking

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port; Compose fixes it to `3000` |
| `GH_MIGRATE_PUBLISH_HOST` | Address where Compose publishes port 3000. Default `127.0.0.1` |
| `ORIGIN` | Exact browser-visible origin including scheme and port. Container default `http://localhost:3000` |
| `ADDRESS_HEADER` | Trusted proxy header for the client address |
| `XFF_DEPTH` | Trusted proxy hops in the forwarded chain |

A wrong `ORIGIN` rejects logins and JSON writes. Set the proxy headers only when
every request passes through that proxy; throttling uses the resolved address.

## GitHub Source And Target

| Variable | Purpose |
|---|---|
| `GH_SOURCE_API_URL` | GitHub source API URL. Default `https://api.github.com` |
| `GH_SOURCE_ORG` | GitHub source organization scope |
| `GH_SOURCE_PAT` | GitHub source personal access token |
| `GH_SOURCE_APP_ID` | GitHub source App ID |
| `GH_SOURCE_APP_PRIVATE_KEY` | GitHub source App private key |
| `GH_SOURCE_APP_INSTALLATION_ID` | GitHub source App installation ID |
| `GH_TARGET_ORG` | GHEC target organization allowlist |
| `GH_TARGET_PAT` | GHEC target personal access token |
| `GH_TARGET_APP_ID` | GHEC target App ID |
| `GH_TARGET_APP_PRIVATE_KEY` | GHEC target App private key |
| `GH_TARGET_APP_INSTALLATION_ID` | GHEC target App installation ID |
| `GH_ALLOW_INSECURE_SOURCE_TLS` | Comma-separated normalized GitHub source API URLs (including port and path) that may use `noSslVerify`. Empty by default |
| `GH_ALLOWED_SOURCE_API_URLS` | Allowlist for request-overridden GitHub source API URLs |

Configure a PAT or all three App values per side. Prefer the App: its tokens
refresh, so recovery never depends on a stored request secret. Skipping TLS
verification lets an on-path system impersonate the source; prefer installing
the CA. An allowed exception is audited and rechecked at dispatch and recovery.

## Repository Analysis

| Variable | Purpose |
|---|---|
| `ANALYSIS_DIR` | Analyzer-only workspace for temporary mirrors. Default `/analysis` |
| `ANALYSIS_WORKSPACE_LIMIT_BYTES` | Optional ceiling on analyzer workspace bytes |
| `ANALYSIS_RUN_ONCE` | `true` processes at most one queued repository, then exits. Default `false` |
| `ANALYSIS_HEALTH_PORT` | Loopback health listener for continuous analysis. The analyzer image sets `3001`; unset disables it |

Sizing is in [Deployment](deployment.md#repository-analysis).

## GitLab Source

| Variable | Purpose |
|---|---|
| `GITLAB_SOURCE_API_URL` | GitLab base or API URL |
| `GITLAB_SOURCE_PAT` | GitLab access token |
| `GITLAB_SOURCE_USERNAME` | Username passed to the GitLab exporter (GHES route) |
| `GITLAB_SOURCE_NAMESPACE` | Group scope for server-owned credentials |
| `GITLAB_SOURCE_MAX_ARCHIVE_BYTES` | Largest accepted export. Default 40 GiB |
| `GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS` | Export download timeout. Default 30 minutes |
| `GITLAB_SOURCE_PROFILE_REQUEST_BUDGET` | Positive integer cap on every API request one profile run makes, retries and pages included. Default `100000`; an invalid value rejects the profile |

GitLab credentials are server-owned. For GitLab.com, use `https://gitlab.com`
(or `/api/v4`) exactly: HTTPS, default port, no path prefix, no redirects. Set
`GITLAB_SOURCE_NAMESPACE` to the enterprise group; an enterprise-wide GitLab.com
profile must name it. A spent request budget still completes the profile;
uncollected data is marked unavailable (`request-budget`).

## Bitbucket Cloud Source

| Variable | Purpose |
|---|---|
| `BITBUCKET_SOURCE_EDITION` | `cloud`, or the default `data-center` |
| `BITBUCKET_CLOUD_WORKSPACE` | Exact Cloud workspace slug; this is the migration scope |
| `BITBUCKET_CLOUD_EMAIL` | Atlassian account email for REST Basic authentication |
| `BITBUCKET_CLOUD_API_TOKEN` | API token with repository and pull-request read scopes |
| `BITBUCKET_CLOUD_TOKEN_EXPIRES_AT` | Token expiry as ISO 8601; required |

Cloud uses `https://api.bitbucket.org/2.0` and builds its archive in the
dashboard, so it needs a writable absolute `ARCHIVE_DIR` with room for the mirror
and archive. Coverage and limits are in the
[fixture assumptions](../tests/providers/bitbucket/cloud/README.md).

## Bitbucket Data Center Source

| Variable | Purpose |
|---|---|
| `BITBUCKET_SERVER_URL` | Bitbucket Server/Data Center base URL |
| `BITBUCKET_SERVER_USERNAME` | API username |
| `BITBUCKET_SERVER_PASSWORD` | API password or token |
| `BITBUCKET_SERVER_PROJECT_KEYS` | Project-key allowlist for server-owned credentials |
| `PROFILE_CONNECTION_SCOPE` | Provider IDs (`bitbucket-server`, `gitlab`, `github`) whose profiling and discovery cover everything the credential reads. Never widens migration |
| `BITBUCKET_SERVER_ALLOW_INSECURE_HTTP` | Allow plain HTTP for a trusted source. Default `false` |
| `BITBUCKET_SERVER_SSH_HOST` | Source SSH host for native archive retrieval (GHEC route) |
| `BITBUCKET_SERVER_SSH_PORT` | Source SSH port. Default `22` |
| `BITBUCKET_SERVER_SSH_USERNAME` | Source SSH username |
| `BITBUCKET_SERVER_SSH_PRIVATE_KEY` | Source SSH private key, PEM or base64 PEM |
| `BITBUCKET_SERVER_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 host key |
| `BITBUCKET_SERVER_SHARED_HOME` | Shared home on the source host. Default `/var/atlassian/application-data/bitbucket/shared` |
| `BITBUCKET_SERVER_MAX_ARCHIVE_BYTES` | Largest accepted archive. Default 40 GiB |

Source SSH and shared home are used only for **Bitbucket → GHEC**. The GHES
route uses HTTPS credentials in the exporter and SSH on the GHES side; see
[Bitbucket Data Center to GHES](bitbucket-datacenter-to-ghes.md).

## GHES Target

| Variable | Purpose |
|---|---|
| `GHES_TARGET_ID` | Stable target profile ID. Default `ghes` |
| `GHES_TARGET_NAME` | Operator-facing target name |
| `GHES_TARGET_API_URL` | GHES API URL |
| `GHES_TARGET_ORG` | Comma-separated organization allowlist; listed automatically in **Manage targets** |
| `GHES_TARGET_ADMIN_USERNAME` | Site-admin login for `ghe-migrator import` (not the SSH account) |
| `GHES_TARGET_ADMIN_PAT` | That site admin's PAT, issued by the appliance; also used for API reads |
| `GHES_TARGET_SSH_HOST` | Administrative SSH host |
| `GHES_TARGET_SSH_PORT` | Administrative SSH port. Default `122` |
| `GHES_TARGET_SSH_USERNAME` | Administrative SSH username. Default `admin` |
| `GHES_TARGET_SSH_PRIVATE_KEY` | Administrative SSH private key, PEM or base64 PEM |
| `GHES_TARGET_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 host key |
| `GHES_TARGET_REMOTE_DIR` | Remote staging directory. Default `/home/admin` |

One GHES target can be configured alongside the built-in GHEC target. GHES
credentials are never passed to exporters.

## Exporters And Archives

| Variable | Purpose |
|---|---|
| `ARCHIVE_DIR` | Absolute archive directory for the dashboard; Compose mounts the shared volume at `/archives` |
| `EXPORTER_RUNTIME` | Container runtime executable, without arguments. Default `docker` |
| `EXPORTER_ARCHIVE_VOLUME` | Named volume mounted in exporters at `/workspace`; same storage as `ARCHIVE_DIR`. Compose sets `gh-migrate-archives`; required outside Compose |
| `GL_EXPORTER_IMAGE` | GitLab exporter image. The GitLab override sets `gh-migrate/gitlab-exporter:1.7.17`; no code default |
| `BBS_EXPORTER_IMAGE` | Bitbucket exporter image. Compose sets `gh-migrate/bitbucket-exporter:1.13.0`; required outside Compose |
| `EXPORTER_NETWORK` | Exporter network mode or name; `host` is rejected. Default `bridge` |
| `EXPORTER_MEMORY` | Exporter memory limit. Default `2g` |
| `EXPORTER_CPUS` | Exporter CPU limit. Default `2` |
| `EXPORTER_PIDS_LIMIT` | Exporter process limit. Default `256` |
| `EXPORTER_TMPFS_SIZE` | Exporter temporary filesystem. Default `1g` |
| `GHES_EXPORT_TIMEOUT_MS` | Wait for a local exporter, measured from durable job creation across restarts. Default six hours, also used for an invalid value |
| `GHES_SSH_COMMAND_TIMEOUT_MS` | Deadline for each GHES SSH command or SCP transfer, 1–2147483647. Default six hours |

Exporters run without target credentials and with bounded resources.

### Build from a private release path

The toolkit ships exporter recipes in `deploy/bitbucket/` and `deploy/gitlab/`,
not exporter software. Pass the
[build helper](../scripts/packaging/build-exporter.py) a provider and the release
directory (containing `Gemfile.lock`) or its `.tar.gz`. It needs Python 3.9+ and
Compose v2 on the dashboard's Docker host, reads no `.env` or credentials, and
pushes nothing. For a custom tag, export the image variable for the build and
set the same value in `.env`.

```sh
python3 scripts/packaging/build-exporter.py bitbucket /private/bbs-exporter-1.13.0
python3 scripts/packaging/build-exporter.py gitlab /private/gl-exporter-1.7.17.tar.gz
```

Then add the override as in [Compose file layout](deployment.md#compose-file-layout).

### Run `bun run dev` against local source containers

`bun run dev` reads the root `.env` and the shell, not Compose files (see
[Development](development.md#setup)).

- **Sign-in.** `.env.example` is unauthenticated, so run
  `bun run dev -- --host 127.0.0.1`, or set `GH_MIGRATE_ALLOW_UNAUTHENTICATED=false`
  and the bootstrap values before the first start.
- **Archives.** For GHES routes, set an absolute `ARCHIVE_DIR`,
  `EXPORTER_ARCHIVE_VOLUME` and the exporter image. Back the volume with that
  directory:

  ```sh
  export ARCHIVE_DIR=/absolute/path/to/dev-archives
  mkdir -p "$ARCHIVE_DIR" && test -w "$ARCHIVE_DIR"
  docker volume create --driver local --opt type=none --opt o=bind \
    --opt device="$ARCHIVE_DIR" gh-migrate-archives-dev
  ```

- **Network.** Configure the source URL once for the dashboard and exporter.
  Exporters use dashboard-local hostname mappings and map loopback names to
  the container host gateway. Publish the source port on an address reachable
  from that gateway. Use a hostname for a loopback source because connections
  to a literal loopback IP stay inside the container. `EXPORTER_NETWORK`
  selects the Docker network (default `bridge`).
- **TLS.** Trust a private CA on the host, start with
  `NODE_EXTRA_CA_CERTS=/path/to/ca.crt bun run dev`, and give exporters the same
  CA. Do not disable verification.
- **Compose.** To run a local source with Compose instead, append its `-local`
  override from [Compose file layout](deployment.md#compose-file-layout).
