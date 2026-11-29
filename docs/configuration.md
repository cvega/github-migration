# Configuration

Configuration is read from environment variables at process startup. Keep
tokens, private keys, and passwords in the deployment secret store; do not put
them in browser-visible configuration or migration metadata.

Boolean values use `true` or `false`. Byte and timeout limits are positive
integers unless noted otherwise.

Each setting is checked when the feature that uses it runs, so an optional
integration does not block startup. A rejected setting is reported by variable
name and the rule it breaks, such as `GHES_TARGET_SSH_PORT must be an integer
between 1 and 65535`; the configured value is never shown.

## Core

| Variable | Purpose |
|---|---|
| `DATA_DIR` | Directory containing SQLite data and the exclusive instance lock |
| `GH_MIGRATE_USER` | Username used to create the first administrator when no users exist |
| `GH_MIGRATE_PASS` | Password used to create the first administrator when no users exist |
| `GH_MIGRATE_ALLOW_UNAUTHENTICATED` | Explicitly permit operation without dashboard login |
| `GH_MIGRATE_METRICS_TOKEN` | Optional bearer token enabling the Prometheus metrics endpoint; must contain no whitespace |
| `GH_ALLOW_CREDENTIAL_OVERRIDE` | Permit request-scoped GitHub credentials and source URL overrides |
| `MIGRATION_RETENTION_DAYS` | Startup pruning age for terminal migration history; default 90 days, `0` disables age pruning |
| `MIGRATION_RETENTION_ROWS` | Startup pruning limit for terminal migration rows; default 100,000, `0` disables row pruning |
| `PROFILE_RETENTION_DAYS` | Startup pruning age for terminal profile history; default 90 days, `0` disables age pruning |
| `PROFILE_RETENTION_RUNS` | Startup pruning limit for terminal profile runs; default 500, `0` disables run-count pruning |

On the first authenticated startup, configure both bootstrap values. The
dashboard hashes the password with Argon2id and stores the administrator in
SQLite. Later startups use stored users, so the bootstrap values can be removed.
Administrators add operators and other administrators through **Manage users**.

Usernames are case-insensitively unique. New passwords contain 12-128
characters. Sessions are opaque, revocable, limited to five per user, and expire
after seven days. Unauthenticated mode must be explicitly enabled and should be
limited to a trusted network. It cannot be enabled after users have been created.

Sign-in allows five attempts per username and client address, and twenty across
all usernames from one address, in a rolling 15-minute window. Pending and
failed attempts count toward these limits. A successful attempt releases its
own reservation. Each dashboard process verifies up to five sign-ins at once.
Reaching an attempt limit returns HTTP 429 with a 900-second Retry-After. When
all five verification slots are busy, sign-in returns HTTP 503 with a one-second
Retry-After and the request consumes no attempt.

Migration, profile, failed-login, and expired-session retention is enforced at
process startup. A continuously running process can temporarily retain rows
beyond an age limit until its next restart. Profiles with queued, running, or
finalizing repository analysis are exempt from age pruning and the retained-run
count. Once analysis is terminal, retention uses the original profile timestamps.

The metrics endpoint is disabled when `GH_MIGRATE_METRICS_TOKEN` is unset or
empty, including in unauthenticated dashboard mode. Use a separate,
cryptographically random token, store it as a secret, and use TLS or a trusted
private network for scrapes. See [API Reference](api.md#prometheus-metrics).

## Runtime And Networking

| Variable | Purpose |
|---|---|
| `PORT` | Adapter-node HTTP port; Compose fixes this to `3000` |
| `GH_MIGRATE_PUBLISH_HOST` | Host address where Compose publishes port 3000; default `127.0.0.1` |
| `ORIGIN` | Exact browser-visible origin, including scheme and port; container/Compose default `http://localhost:3000` |
| `ADDRESS_HEADER` | Trusted proxy header used to resolve the client address |
| `XFF_DEPTH` | Number of trusted proxy hops in the forwarded address chain |

Compose is loopback-only by default. Set `GH_MIGRATE_PUBLISH_HOST=0.0.0.0` only
when a firewall or reverse proxy provides the intended network boundary.
Configure `ADDRESS_HEADER` and `XFF_DEPTH` only when every request passes through
the trusted proxy; login throttling uses the resolved client address.

Set `ORIGIN` for direct HTTP access as well as reverse proxies. For example,
use `http://127.0.0.1:3000` when browsing that address, or
`https://migrate.example.com` behind TLS termination. The hostname, scheme, and
port must match the browser URL; a mismatch rejects login forms and JSON API
writes. Keep origin protection enabled.

## GitHub Source And Target

| Variable | Purpose |
|---|---|
| `GH_SOURCE_API_URL` | Default GitHub source API URL |
| `GH_SOURCE_ORG` | Default GitHub source organization |
| `GH_SOURCE_PAT` | GitHub source personal access token |
| `GH_SOURCE_APP_ID` | GitHub source App ID |
| `GH_SOURCE_APP_PRIVATE_KEY` | GitHub source App private key |
| `GH_SOURCE_APP_INSTALLATION_ID` | GitHub source App installation ID |
| `GH_TARGET_ORG` | Default GitHub target organization |
| `GH_TARGET_PAT` | GitHub target personal access token |
| `GH_TARGET_APP_ID` | GitHub target App ID |
| `GH_TARGET_APP_PRIVATE_KEY` | GitHub target App private key |
| `GH_TARGET_APP_INSTALLATION_ID` | GitHub target App installation ID |
| `GH_ALLOW_INSECURE_SOURCE_TLS` | Comma-separated GitHub source HTTPS API URLs permitted to use `noSslVerify`. Empty by default. Matches the normalized API URL including port and path. |
| `GH_ALLOWED_SOURCE_API_URLS` | Allowlist for request-overridden GitHub source API URLs |

For each GitHub side, configure either a PAT or all three App values. GitHub App
credentials are preferred for long-running, crash-recoverable work because
installation tokens can refresh without persisting a request secret.

Disabling source certificate verification allows an on-path system to impersonate the source and receive its credentials and migration data. Prefer installing the source CA. An exception permits an administrator to select the option for that source, subject to the usual credential and access rules. Starts and restarts record admission in the audit log. Dispatch and recovery record each allowed or denied use with the source origin and system actor. Restart reuses the stored option unless explicitly disabled. Dispatch and recovery recheck the current policy.

GitHub source API calls using the exception reject automatic redirects. GHES
archive discovery reads the redirect location for the separate archive transfer.

## Repository Analysis

| Variable | Purpose |
|---|---|
| `ANALYSIS_DIR` | Analyzer-only workspace for temporary repository mirrors; default `/analysis` |
| `ANALYSIS_WORKSPACE_LIMIT_BYTES` | Optional maximum analyzer workspace usage in bytes |
| `ANALYSIS_RUN_ONCE` | Process at most one queued repository when set to `true` |
| `ANALYSIS_HEALTH_PORT` | Loopback-only health listener for continuous analysis. Defaults to `3001` in the analyzer image. Set a port to enable it when running the worker directly. |

The analyzer shares `DATA_DIR` with the dashboard to claim durable jobs and
stores temporary mirrors only in `ANALYSIS_DIR`. It removes each mirror after
the repository succeeds or fails.

## GitLab Source

| Variable | Purpose |
|---|---|
| `GITLAB_SOURCE_API_URL` | GitLab base or API URL |
| `GITLAB_SOURCE_PAT` | GitLab access token |
| `GITLAB_SOURCE_USERNAME` | Username supplied to the GitLab exporter |
| `GITLAB_SOURCE_NAMESPACE` | Optional configured namespace scope |
| `GITLAB_SOURCE_MAX_ARCHIVE_BYTES` | Maximum accepted GitLab export size |
| `GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS` | GitLab archive download timeout |
| `GITLAB_SOURCE_PROFILE_REQUEST_BUDGET` | Positive integer limit on all GitLab API requests, retries and pagination included, that one profile run may spend across inventory and metric collection. Defaults to `100000`; a non-integer or non-positive value rejects the profile request. |

GitLab credentials are server-owned and cannot be overridden by a browser
request.

**GitLab.com.** Set `GITLAB_SOURCE_API_URL` to `https://gitlab.com` (or
`https://gitlab.com/api/v4`). A GitLab.com URL must use HTTPS on the default
port with no path prefix; any other form is rejected, even for an
administrator who has enabled insecure HTTP for a self-managed source. The
token is a personal access token sent only to that origin. Redirects are not
followed. Set `GITLAB_SOURCE_NAMESPACE` to the enterprise group so the server
credentials cannot start migrations for other groups the token can read. An
enterprise-wide profile on GitLab.com must name that group, because the
dashboard does not enumerate every group visible to the token there. GitLab
documents `read_api` and `api` token scopes but not the scope its project export
endpoints need, so the minimum scope is unconfirmed.

The profile request budget is one allowance for the whole run. It is measured
from the start of the run and spent by every request the run makes, including
required project listing pages, optional statistics requests during inventory,
metric collection, retries and further pages. Concurrent workers cannot exceed
it. Required listing pages are never refused, but they use the allowance, so a
small value leaves less or nothing for optional requests. Optional per-project
statistics requests during inventory also keep their own 10,000-attempt cutoff
and stop at whichever limit comes first; only the shared budget stops metric
collection. When it is spent, the
profile still completes: projects stay in the inventory, collected evidence is
kept, and anything not collected is recorded as unavailable with reason
`request-budget`. A count whose pagination was cut short is kept as a lower
bound, and a commit count whose default-branch head was read but whose sequence
lookup was refused is recorded as at least one.

## Bitbucket Cloud source

| Variable | Purpose |
|---|---|
| `BITBUCKET_SOURCE_EDITION` | Select `cloud` or the default `data-center` for this deployment |
| `BITBUCKET_CLOUD_WORKSPACE` | Exact Cloud workspace slug |
| `BITBUCKET_CLOUD_EMAIL` | Atlassian account email for REST Basic authentication |
| `BITBUCKET_CLOUD_API_TOKEN` | Dedicated API token with repository and pull-request read scopes |
| `BITBUCKET_CLOUD_TOKEN_EXPIRES_AT` | Token expiration as an ISO 8601 timestamp |

Cloud migrations use the canonical API URL `https://api.bitbucket.org/2.0`. Supply an absolute writable `ARCHIVE_DIR` with space for the mirror and compressed archive and install Git and tar on the dashboard host. The dashboard image includes both tools.

Cloud archive coverage includes Git refs, commits, repository metadata and same-repository pull requests. See the [fixture assumptions and fidelity limits](../tests/providers/bitbucket/cloud/README.md).

## Bitbucket Server Source

For a complete GHES deployment, including a working Compose configuration, see
[Bitbucket Data Center to GHES](bitbucket-datacenter-to-ghes.md).

| Variable | Purpose |
|---|---|
| `BITBUCKET_SERVER_URL` | Bitbucket Server/Data Center base URL |
| `BITBUCKET_SERVER_USERNAME` | Bitbucket API username |
| `BITBUCKET_SERVER_PASSWORD` | Bitbucket API password or token |
| `BITBUCKET_SERVER_PROJECT_KEYS` | Project-key allowlist for server-owned migration credentials; set it explicitly to restrict the source scope |
| `PROFILE_CONNECTION_SCOPE` | Optional provider IDs (`bitbucket-server`, `gitlab`, `github`) for credential-wide profiling; migration restrictions remain unchanged |
| `BITBUCKET_SERVER_ALLOW_INSECURE_HTTP` | Allow plain HTTP for an explicitly trusted source |
| `BITBUCKET_SERVER_SSH_HOST` | Administrative SSH host used for archive access |
| `BITBUCKET_SERVER_SSH_PORT` | Administrative SSH port |
| `BITBUCKET_SERVER_SSH_USERNAME` | Administrative SSH username |
| `BITBUCKET_SERVER_SSH_PRIVATE_KEY` | Administrative SSH private key |
| `BITBUCKET_SERVER_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 SSH host key |
| `BITBUCKET_SERVER_SHARED_HOME` | Bitbucket shared-home path on the source host |
| `BITBUCKET_SERVER_MAX_ARCHIVE_BYTES` | Maximum accepted Bitbucket archive size |

Plain HTTP is rejected unless its explicit override is enabled. The Bitbucket
SSH and shared-home settings are for native archive retrieval on **Bitbucket →
GHEC** only. For **Bitbucket → GHES**, the exporter uses Bitbucket HTTP(S)
credentials; SSH and the pinned host key are on the **GHES** side.

## GHES Targets

Bitbucket Server and GitLab migrations can use the GHES target. GitLab to GHES
also needs `GITLAB_SOURCE_USERNAME` and `GL_EXPORTER_IMAGE` for the exporter;
the [route matrix](route-matrix.md) states its evidence level.

| Variable | Purpose |
|---|---|
| `GHES_TARGET_ID` | Stable identifier for the configured GHES target profile |
| `GHES_TARGET_NAME` | Operator-facing GHES target name |
| `GHES_TARGET_API_URL` | GHES API URL |
| `GHES_TARGET_ORG` | Comma-separated GHES organization allowlist for server-owned credentials; these organizations also appear in Manage targets |
| `GHES_TARGET_ADMIN_USERNAME` | GHES site-admin login used for `ghe-migrator import` (distinct from the SSH account) |
| `GHES_TARGET_ADMIN_PAT` | PAT for that site admin, issued by the GHES appliance; also used for target API reads |
| `GHES_TARGET_SSH_HOST` | GHES administrative SSH host |
| `GHES_TARGET_SSH_PORT` | GHES administrative SSH port |
| `GHES_TARGET_SSH_USERNAME` | GHES administrative SSH username |
| `GHES_TARGET_SSH_PRIVATE_KEY` | GHES administrative SSH private key |
| `GHES_TARGET_SSH_HOST_KEY_SHA256` | Required pinned SHA-256 SSH host key |
| `GHES_TARGET_REMOTE_DIR` | Remote staging directory for migration archives |

The dashboard currently exposes one configured GHES profile plus the built-in
GHEC target. GHES API and SSH credentials are server-owned and never passed to
exporter containers.

## Exporters And Archives

| Variable | Purpose |
|---|---|
| `ARCHIVE_DIR` | Absolute archive directory visible to the dashboard process; Compose mounts the shared archive volume at `/archives` |
| `EXPORTER_RUNTIME` | Container runtime executable name or path (default `docker`). Use only ASCII letters, digits, dot, underscore, slash or hyphen; do not include arguments. |
| `GHES_SSH_COMMAND_TIMEOUT_MS` | Local deadline for each GHES SSH command or SCP transfer. Defaults to six hours. Accepts 1–2147483647 milliseconds. |
| `GHES_EXPORT_TIMEOUT_MS` | Maximum time to wait for a local exporter, measured from durable job creation across restarts. Accepts 1–2147483647 milliseconds and defaults to 21600000 (6 hours) when unset or invalid. |
| `EXPORTER_NETWORK` | Container network mode or network name |
| `EXPORTER_MEMORY` | Exporter memory limit |
| `EXPORTER_CPUS` | Exporter CPU limit |
| `EXPORTER_PIDS_LIMIT` | Exporter process-count limit |
| `EXPORTER_TMPFS_SIZE` | Exporter temporary-filesystem size |
| `EXPORTER_ARCHIVE_VOLUME` | Named volume mounted into exporters at `/workspace`; must be the same storage as `ARCHIVE_DIR`. Compose defaults it to `gh-migrate-archives`; required outside Compose |
| `GL_EXPORTER_IMAGE` | GitLab exporter image. The GitLab exporter override defaults it to `gh-migrate/gitlab-exporter:1.7.17`; it has no code default |
| `BBS_EXPORTER_IMAGE` | Bitbucket exporter image. Compose defaults it to `gh-migrate/bitbucket-exporter:1.13.0`; required outside Compose |

Exporter processes run without target credentials. Their network, memory, CPU,
PID, and temporary-storage limits should remain bounded in production.

### Build from a private release path

The dashboard supplies the recipes, not the exporter source or images. From the
dashboard root, pass the [build helper](../scripts/packaging/build-exporter.py)
a provider and **one local path**. Either provider accepts a release directory
or a `.tar.gz` directly; no manual extraction or exporter repository access is needed.

```sh
python3 scripts/packaging/build-exporter.py bitbucket /private/bbs-exporter-1.13.0
python3 scripts/packaging/build-exporter.py gitlab /private/gl-exporter-1.7.17.tar.gz
```

| Provider | Build recipe | Compose override / build service | Default local image |
|---|---|---|---|
| Bitbucket Server/DC | [Dockerfile.bitbucket-exporter](../deploy/bitbucket/Dockerfile.bitbucket-exporter) | [compose.bitbucket-exporter.yml](../deploy/bitbucket/compose.bitbucket-exporter.yml) / `bitbucket-exporter` | `gh-migrate/bitbucket-exporter:1.13.0` |
| GitLab Self-Managed | [Dockerfile.gitlab-exporter](../deploy/gitlab/Dockerfile.gitlab-exporter) | [compose.gitlab-exporter.yml](../deploy/gitlab/compose.gitlab-exporter.yml) / `gitlab-exporter` | `gh-migrate/gitlab-exporter:1.7.17` |

Use Python 3.9+ and Compose v2 on the trusted Docker host that runs the dashboard.
The helper invokes `docker compose` by default; set `EXPORTER_RUNTIME=podman`
in the build shell to use `podman compose` against the same engine.
Use the actual release directory containing `Gemfile.lock` and the provider's
`.gemspec`, not its parent. A tarball can be flat or have one enclosing release
folder. The helper stages only the manifests, license, `lib/` and `exe/` in a
private temporary build context and removes it afterward. It does not read the
dashboard's `.env`, use migration credentials, push an image, start a daemon, or
require the other provider's release. To use a custom local tag, export
`BBS_EXPORTER_IMAGE` or `GL_EXPORTER_IMAGE` in the build shell and set the same
value in the deployment `.env`.

For deployment, append the chosen exporter override(s) to `docker-compose.yml`
in `COMPOSE_FILE`, e.g. `docker-compose.yml:deploy/gitlab/compose.gitlab-exporter.yml`.
Each grants the dashboard access to the runtime socket.
Exporter build services have opt-in `bitbucket-tools` and `gitlab-tools`
profiles; the dashboard starts short-lived containers only when needed.
For existing deployments using root-level overrides, see the
[path upgrade example](deployment.md#compose-file-layout).

For a local source only, also append [deploy/bitbucket/compose.bitbucket-local.yml](../deploy/bitbucket/compose.bitbucket-local.yml)
or [deploy/gitlab/compose.gitlab-local.yml](../deploy/gitlab/compose.gitlab-local.yml) to connect the dashboard
to that source's existing network (`bitbucket-local_default` or
`gh-migrate-gitlab-pilot_default`). Start the source first. These files do not change
the workers' shared `EXPORTER_NETWORK` or configure TLS trust. Keep an active
Bitbucket worker network unchanged when rehearsing GitLab separately.

### Run `bun run dev` against local source containers

Outside Compose, `bun run dev` uses the root `.env` and inherited environment
variables (see [local overrides](development.md#setup)); it does not apply
settings from `docker-compose.yml` or its overrides. The steps below apply
to a development host running a local Bitbucket or GitLab source stack; they
change no production setting. Of these local routes, **Bitbucket → GHES** and
**GitLab → GHES** start exporter containers. GitLab sources target GHEC through
the GitLab export API, which needs no exporter image.

**Binding and sign-in.** The development server listens on all interfaces by
default, and `.env.example` enables `GH_MIGRATE_ALLOW_UNAUTHENTICATED=true`.
With source credentials configured, bind it to loopback:

```sh
bun run dev -- --host 127.0.0.1
```

If other devices must reach it, set `GH_MIGRATE_ALLOW_UNAUTHENTICATED=false`
explicitly (removing the line is not enough if another environment source sets
it), set `GH_MIGRATE_USER`, and set `GH_MIGRATE_PASS` to a unique password you
choose, at least 12 characters, that is not reused elsewhere. Do this before the
first start against an empty `DATA_DIR`; the values create the first
administrator only while the user table is empty. Keep the host on a trusted
network.

**Exporter settings.** For Bitbucket → GHES, set `ARCHIVE_DIR` to an absolute
host directory and set `EXPORTER_ARCHIVE_VOLUME` and `BBS_EXPORTER_IMAGE`
explicitly; the dashboard has no code default for either. Exporters run as the
owner of `ARCHIVE_DIR` and see storage only through a named volume
(`type=volume`) at `/workspace`, so the volume must be backed by that same
directory. Create the directory as the user that runs `bun run dev`, then create
a bind-backed local volume once. Export the same path in the shell, because
`.env` is not loaded into it:

```sh
export ARCHIVE_DIR=/absolute/path/to/dev-archives
mkdir -p "$ARCHIVE_DIR" && test -w "$ARCHIVE_DIR"
docker volume create --driver local --opt type=none --opt o=bind \
  --opt device="$ARCHIVE_DIR" gh-migrate-archives-dev
```

The bind is resolved when an exporter starts, so the directory must exist before
the first export. Set the same `ARCHIVE_DIR` in `.env`.

Set `EXPORTER_ARCHIVE_VOLUME` to that name. Do not reuse a volume that another
deployment mounts. Set `EXPORTER_NETWORK` to the source stack's Docker network,
such as `bitbucket-local_default`, so exporters can reach the source; `host` is
rejected.

**Hostnames and ports.** The source URL must work both from the development
host and from containers. Use the source's Docker service hostname, not
`localhost`, and map it to `127.0.0.1` in the host's `/etc/hosts`. A hosts entry
maps only the name, so publish the source on the same host port it uses inside
the network, or the URL fails on one side. On WSL, set `generateHosts = false`
under `[network]` in `/etc/wsl.conf` so these entries persist after restart.

**TLS trust.** If the source uses a private CA, such as a local GitLab pilot CA,
add it to the host trust store (for example with `update-ca-certificates` on
Debian or Ubuntu) and start the dashboard with
`NODE_EXTRA_CA_CERTS=/path/to/local-ca.crt bun run dev`. Exporter containers
need the same CA in their own trust store. Do not disable TLS verification.

**Discovery scope.** Without `PROFILE_CONNECTION_SCOPE`, enterprise discovery
queues only groups within `GITLAB_SOURCE_NAMESPACE` or projects listed in
`BITBUCKET_SERVER_PROJECT_KEYS`; with an empty value, it queues everything the
credential can read. Adding a provider to `PROFILE_CONNECTION_SCOPE` widens
profiling only, never migration access. GitLab discovery skips a subgroup when
its parent group is also queued, because a group profile already includes the
projects in all of its subgroups.

### Verify the GitLab exporter locally

```sh
docker run --rm --network none --read-only --tmpfs /tmp \
  "${GL_EXPORTER_IMAGE:-gh-migrate/gitlab-exporter:1.7.17}" gl_exporter --version
```

The expected version is `Gitlab Exporter 1.7.17`. The image runs one export and
exits; do not start an exporter service. For a source-only rehearsal, invoke
`gl_exporter --namespace GROUP/SUBGROUP --project REPO --out-file /workspace/export.tar.gz --lock-projects=false`.
Mount a private writable directory at `/workspace` and pass only
`GITLAB_API_ENDPOINT` (ending in `/api/v4`), `GITLAB_USERNAME`, and
`GITLAB_API_PRIVATE_TOKEN` from the environment. The container must reach the
GitLab hostname and trust its TLS certificate for **both API reads and Git
cloning**. For an internal CA, use an approved image trust store or mount a
trusted CA bundle read-only at `/etc/ssl/certs/ca-certificates.crt` for the
standalone run. Do not disable TLS verification.

This prepares the **source archive only**; a standalone run imports nothing
into GHES.
In the 1.7.17 pilot, the manifest declared `main` and the archive contained the
correct `main` tip, but its bare Git `HEAD` pointed to a nonexistent `master`.
The default branch after a GHES import has not yet been verified.
