# Configuration

Every environment variable, with its default when unset. Keep secrets in the
deployment secret store. Booleans are `true` or `false`. Each setting is checked
when its feature runs, and a rejected value is reported by name and rule, never
by value. Compose and the images set `DATA_DIR=/data`, `ARCHIVE_DIR=/archives`
and `ANALYSIS_DIR=/analysis`. Installation is in [Deployment](deployment.md).

Cloud and self-hosted sources have separate credential and scope settings. Current workflows use one edition per vendor. A configured cloud token (or complete GitHub Cloud App) selects the cloud block, including when both blocks are configured. Otherwise workflows read the self-hosted block. Targets use edition names (GHEC, GHES). Each connection uses a URL and a token or supported App credentials. For scope lists (ORGS, GROUPS, PROJECTS), `VAR=` means everything the token can reach and `VAR=a,b` limits it to those names. Each target has one destination list for migrations, Mappings and self-service. A nonempty target setting fixes the list. With an empty setting, admins manage the list in Setup within the credential’s reach. Operator grants still apply to exact source and destination pairs.

Configure Cloud credentials, workspace and token expiry in the Cloud block.
Configure GitHub.com and GitLab.com source settings in their Cloud blocks.

## Core

| Variable | Purpose |
|---|---|
| `DATA_DIR` | SQLite data and the exclusive instance lock. Default `./data` for the dashboard, `/data` for the analyzer |
| `GH_MIGRATE_USER` | First administrator's username, used only while no users exist. Requires `GH_MIGRATE_PASS` |
| `GH_MIGRATE_PASS` | First administrator's password (12–128 characters). Requires `GH_MIGRATE_USER` |
| `GH_MIGRATE_ALLOW_UNAUTHENTICATED` | `true` runs without login on a trusted network. Startup fails if it is `true` while users or bootstrap credentials exist |
| `GH_MIGRATE_METRICS_TOKEN` | Bearer token that enables the [metrics endpoint](api.md#prometheus-metrics); disabled when unset. No whitespace |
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

## GitHub.com and GHE.com Source

| Variable | Purpose |
|---|---|
| `GITHUB_CLOUD_SOURCE_URL` | Leave blank for `https://api.github.com`. For GHE.com set `https://api.<subdomain>.ghe.com` |
| `GITHUB_CLOUD_SOURCE_TOKEN` | GitHub source personal access token |
| `GITHUB_CLOUD_SOURCE_APP_ID` | GitHub source App ID |
| `GITHUB_CLOUD_SOURCE_APP_INSTALLATION_ID` | GitHub source App installation ID |
| `GITHUB_CLOUD_SOURCE_APP_PRIVATE_KEY` | GitHub source App private key |
| `GITHUB_CLOUD_SOURCE_ORGS` | GitHub source organization scope |

## GitHub Enterprise Server Source

| Variable | Purpose |
|---|---|
| `GITHUB_SOURCE_URL` | Required GHES API URL |
| `GITHUB_SOURCE_TOKEN` | GitHub source personal access token |
| `GITHUB_SOURCE_APP_ID` | GitHub source App ID |
| `GITHUB_SOURCE_APP_INSTALLATION_ID` | GitHub source App installation ID |
| `GITHUB_SOURCE_APP_PRIVATE_KEY` | GitHub source App private key |
| `GITHUB_SOURCE_ORGS` | GitHub source organization scope |
| `GITHUB_SOURCE_INSECURE_TLS_URLS` | Comma-separated normalized GitHub source API URLs (including port and path) that may use `noSslVerify`. Empty by default |

Migration sources always use their configured credentials. Destinations use only the credentials configured for the selected GHEC or GHES target. The migration store now requires schema version 19.

## GHEC Target

| Variable | Purpose |
|---|---|
| `GHEC_TARGET_URL` | GHEC API origin. Default `https://api.github.com`; for data residency use `https://api.<subdomain>.ghe.com` |
| `GHEC_TARGET_ORGS` | Target organization scope |
| `GHEC_TARGET_TOKEN` | GHEC target personal access token |
| `GHEC_TARGET_APP_ID` | GHEC target App ID |
| `GHEC_TARGET_APP_PRIVATE_KEY` | GHEC target App private key |
| `GHEC_TARGET_APP_INSTALLATION_ID` | GHEC target App installation ID |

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

## GitLab.com Source

| Variable | Purpose |
|---|---|
| `GITLAB_CLOUD_SOURCE_USERNAME` | Username passed to the GitLab exporter (GHES route) |
| `GITLAB_CLOUD_SOURCE_TOKEN` | GitLab access token |
| `GITLAB_CLOUD_SOURCE_GROUPS` | Group scope for server-owned credentials |
| `GITLAB_CLOUD_SOURCE_MAX_ARCHIVE_BYTES` | Largest accepted export. Default 40 GiB |
| `GITLAB_CLOUD_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS` | Export download timeout. Default 30 minutes |
| `GITLAB_CLOUD_SOURCE_PROFILE_REQUEST_BUDGET` | Positive integer cap on every API request one profile run makes, retries and pages included. Default `100000`; an invalid value rejects the profile |

## GitLab Self-Managed Source

| Variable | Purpose |
|---|---|
| `GITLAB_SOURCE_URL` | GitLab base or API URL |
| `GITLAB_SOURCE_USERNAME` | Username passed to the GitLab exporter (GHES route) |
| `GITLAB_SOURCE_TOKEN` | GitLab access token |
| `GITLAB_SOURCE_GROUPS` | Group scope for server-owned credentials |
| `GITLAB_SOURCE_MAX_ARCHIVE_BYTES` | Largest accepted export. Default 40 GiB |
| `GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS` | Export download timeout. Default 30 minutes |
| `GITLAB_SOURCE_PROFILE_REQUEST_BUDGET` | Positive integer cap on every API request one profile run makes, retries and pages included. Default `100000`; an invalid value rejects the profile |

GitLab credentials are server-owned. GitLab.com uses the fixed API at `https://gitlab.com/api/v4`. Set
`GITLAB_CLOUD_SOURCE_GROUPS` to the enterprise group; an enterprise-wide GitLab.com
profile must name it. A spent request budget still completes the profile;
uncollected data is marked unavailable (`request-budget`).

## Bitbucket Cloud Source

| Variable | Purpose |
|---|---|
| `BITBUCKET_CLOUD_SOURCE_USERNAME` | Atlassian account email for REST Basic authentication |
| `BITBUCKET_CLOUD_SOURCE_TOKEN` | API token with repository and pull-request read scopes |
| `BITBUCKET_CLOUD_SOURCE_WORKSPACE` | Optional exact Cloud workspace slug. Leave empty to discover accessible workspaces (requires `read:workspace:bitbucket`) |
| `BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT` | Token expiry as ISO 8601; required |

Cloud uses `https://api.bitbucket.org/2.0` and builds its archive in the
dashboard, so it needs a writable absolute `ARCHIVE_DIR` with room for the mirror
and archive. Coverage and limits are in the
[fixture assumptions](../tests/providers/bitbucket/cloud/README.md).

## Bitbucket Data Center Source

| Variable | Purpose |
|---|---|
| `BITBUCKET_SOURCE_URL` | Bitbucket Server/Data Center base URL |
| `BITBUCKET_SOURCE_USERNAME` | Dedicated system-admin migration username. A dedicated account isolates CAPTCHA lockouts |
| `BITBUCKET_SOURCE_TOKEN` | Migration user’s password. Data Center HTTP access tokens cannot read repository sizes |
| `BITBUCKET_SOURCE_PROJECTS` | Project-key allowlist for server-owned credentials |
| `BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP` | Allow plain HTTP for a trusted source. Default `false` |
| `BITBUCKET_SOURCE_SSH_HOST` | Source SSH host for native archive retrieval (GHEC route) |
| `BITBUCKET_SOURCE_SSH_PORT` | Source SSH port. Default `22` |
| `BITBUCKET_SOURCE_SSH_USERNAME` | Source SSH username |
| `BITBUCKET_SOURCE_SSH_PRIVATE_KEY` | Source SSH private key, PEM or base64 PEM |
| `BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 host key |
| `BITBUCKET_SOURCE_SHARED_HOME` | Shared home on the source host. Default `/var/atlassian/application-data/bitbucket/shared` |
| `BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES` | Largest accepted archive. Default 40 GiB |

Source SSH and shared home are used only for **Bitbucket → GHEC**. The GHES
route uses HTTPS credentials in the exporter and SSH on the GHES side; see
[Bitbucket Data Center to GHES](bitbucket-datacenter-to-ghes.md).

## GHES Target

| Variable | Purpose |
|---|---|
| `GHES_TARGET_ID` | Stable target profile ID. Default `ghes` |
| `GHES_TARGET_NAME` | Operator-facing target name |
| `GHES_TARGET_URL` | GHES API URL |
| `GHES_TARGET_ORGS` | Target organization scope |
| `GHES_TARGET_USERNAME` | Site-admin login for `ghe-migrator import` (not the SSH account) |
| `GHES_TARGET_TOKEN` | That site admin's PAT, issued by the appliance and used for API reads. To confirm a destination name is available during a dry run, the account must also be an active owner of that organization and its classic PAT must have the `repo` scope. Otherwise a hidden or absent repository gives an unavailable name check. |
| `GHES_TARGET_SSH_HOST` | Administrative SSH host |
| `GHES_TARGET_SSH_PORT` | Administrative SSH port. Default `122` |
| `GHES_TARGET_SSH_USERNAME` | Administrative SSH username. Default `admin` |
| `GHES_TARGET_SSH_PRIVATE_KEY` | Administrative SSH private key, PEM or base64 PEM |
| `GHES_TARGET_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 host key |
| `GHES_TARGET_REMOTE_DIR` | Remote staging directory. Default `/home/admin` |
| `GHES_RUNNER_SOCKET` | Optional absolute Unix socket path for the [local GHES runner](../scripts/ghes-runner/README.md). Requires the pair ID. |
| `GHES_RUNNER_PAIR_ID` | UUID printed at provisioning. Leave both settings unset for direct SSH. |

One GHES target can be configured alongside the built-in GHEC target. GHES
credentials are never passed to exporters.

## Exporters And Archives

| Variable | Purpose |
|---|---|
| `ARCHIVE_DIR` | Absolute archive directory for the dashboard; Compose mounts the shared volume at `/archives` |
| `EXPORTER_RUNTIME` | Container runtime executable, without arguments. Default `docker` |
| `EXPORTER_ARCHIVE_VOLUME` | Named volume mounted in exporters at `/workspace`; same storage as `ARCHIVE_DIR`. Compose sets `gh-migrate-archives`; required outside Compose |
| `GITLAB_EXPORTER_IMAGE` | GitLab exporter image. The GitLab override sets `gh-migrate/gitlab-exporter:1.7.17`; no code default |
| `BITBUCKET_EXPORTER_IMAGE` | Bitbucket exporter image. Compose sets `gh-migrate/bitbucket-exporter:1.13.0`; required outside Compose |
| `EXPORTER_MEMORY` | Exporter memory limit. Default `2g` |
| `EXPORTER_CPUS` | Exporter CPU limit. Default `2` |
| `EXPORTER_PIDS_LIMIT` | Exporter process limit. Default `256` |
| `GHES_TARGET_EXPORT_TIMEOUT_MS` | Wait for a local exporter, measured from durable job creation across restarts. Default six hours, also used for an invalid value |
| `GHES_TARGET_SSH_TIMEOUT_MS` | Deadline for each GHES SSH command or SCP transfer, 1–2147483647. Default six hours |

The GitLab and Bitbucket Data Center exporters stage clones and write the archive on this volume. Profile the repository before export. The launcher requires 2.2 times its profiled repository size in available space after accounting for active exports. Each job has a private temporary directory on the volume and a fixed 16 MiB incidental `/tmp`.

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

### Source connectivity

| Variable | Purpose |
|---|---|
| `SOURCE_CA_BUNDLE` | Optional path to a PEM file of additional trusted source certificates |

Configure the source URL once for profiling and export. Its port must be reachable from Docker containers on the machine running the exporters.

For private source HTTPS, set `SOURCE_CA_BUNDLE` to a readable PEM certificate
bundle. With Compose, set it in `.env` to an absolute path on the Docker
daemon host and append `deploy/compose.source-ca.yml` to `COMPOSE_FILE`.
The override mounts the file read-only at the same path in the dashboard and
analyzer. Exporters mount it directly from the daemon host and combine it
with the stock image's public roots. Grant all three container users read
access. Recreate the services after changing the file or setting.
