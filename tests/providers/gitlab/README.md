# Self-managed GitLab migration evidence

The [route matrix](../../../docs/route-matrix.md#gitlab-evidence) distinguishes
route support from migration evidence. The offline contract in
[`self-managed-migration.test.ts`](self-managed-migration.test.ts) uses
hand-authored GitLab API v4 responses and a locally generated Git bundle and
archive (synthetic fixture set v1). The payloads contain invented project data
and no real credentials or private data. No provider build was sampled. The
separate [CE source harness](compose.yml) pins `19.2.11-ce.0`; it is not the
provenance of these responses, nor is it a destination test.

| Tier | Synthetic source evidence | Recorded source export replay |
| --- | --- | --- |
| CE Free | Baseline export and unavailable approval rules | Missing |
| EE Free | Separate EE Free project; baseline export with the paid endpoint unavailable | Missing |
| EE Premium | Visible required approval rule; omitted protected-branch applicability remains unknown | Missing |
| EE Ultimate | Security scan approval fields are not retained in the profile; extra export content reaches the upload handoff intact | Missing |

All four cases exercise export creation, polling, download, and byte-for-byte
archive handoff to the local upload callback. The handed-off bundle opens as
a Git repository with two commits, two branches, and a tag, and the archive
still contains the fixture's issue and merge request. The executor and SQLite
store are real. Target-side steps are local dependency callbacks, not provider
responses. The suite reads persisted checkpoints at the I/O boundaries,
recovers an acknowledged import by monitoring the same ID without resubmitting,
and requires reconciliation after either export or import acknowledgement is
lost.

**Destination gap:** There is no sanitized recorded GHEC fixture for archive
upload, import, monitoring, or destination inspection in this repository. None
of these tiers is verified against GHEC. The handoff does not establish that
GHEC accepts the archive, preserves Git refs or supported metadata, or drops
unsupported extras as intended. No live provider runs are part of this suite.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file tests/providers/gitlab/self-managed-migration.test.ts
bun run verify provider-fixtures
```

## GitLab.com (hosted) evidence

[`hosted-migration.test.ts`](hosted-migration.test.ts) reuses the synthetic
fixture archive with an origin of `https://gitlab.com` (synthetic hosted fixture
set v1). Every exchange is hand-authored to the shape of the documented project
export API. **No GitLab.com response has been recorded or sanitized, and no
request leaves the process.** The suite checks the dashboard's side of the
contract:

- All source requests go to the GitLab.com origin with the token only there,
  and redirects are never followed. A redirect to a signed storage URL fails the
  migration without leaking the token or URL into stored rows or events.
- Export creation rejected with 401, 403, 404 or 429 fails the migration with no
  target write. A gateway failure on creation requires reconciliation.
- A throttled or oversized download uploads nothing and leaves no partial file.
- An acknowledged import is resumed by monitoring its ID, never resubmitted,
  and recovery keeps the admitted `https://gitlab.com/api/v4` source URL.

**Evidence gaps (not verified, not claimed):**

- No sanitized recording of GitLab.com project export, status or download
  responses exists in this repository. Whether GitLab.com serves the archive
  directly or by redirect to object storage is unknown. If it redirects, the
  current client rejects the download.
- The token scope that export creation and download require is unconfirmed by
  the GitLab documentation consulted.
- GitLab's documentation lists default limits of 6 export requests per minute
  per user and 1 download per minute per user and project. Those are documented
  defaults, not observed GitLab.com behavior, and the client does not retry a
  throttled download.
- No GHEC import of a GitLab.com archive has been recorded, so GHEC acceptance
  of hosted archives and the fidelity of migrated data are unverified.
- GitLab.com to GHES has its own synthetic suite, described below.

## GitLab to GHES evidence

[`ghes-migration.test.ts`](ghes-migration.test.ts) (synthetic GHES fixture set
v1, built by [`ghes-migration.fixture.ts`](ghes-migration.fixture.ts)) runs
five fixtures through the registered `gitlab-ghes` executor: GitLab.com and
self-managed CE Free, EE Free, EE Premium and EE Ultimate. The executor, exporter
worker, GHES SSH client, recovery policy and in-memory SQLite store are real.
The GitLab fetch, the container runtime CLI, the SSH transport and the target
count lookup are synthetic, and no request leaves the process.

| Fixture | Synthetic scenario | Recorded or live evidence |
| --- | --- | --- |
| GitLab.com | Baseline archive through prepare, map, import, audit and unlock; source unlock with a lost response repeats only the unlock | None |
| CE Free | Baseline archive and import | None |
| EE Free | Baseline archive and import from a separate EE project | None |
| EE Premium | Premium-only project fields and a protected-branch manifest reach GHES unchanged; the profile sees the approval rule | None |
| EE Ultimate | An Ultimate-only project field is added and a deprecated one omitted; a security-policy manifest reaches GHES unchanged and, when GHES reports it as not imported, the run stops before unlock on the same GUID | None |

Each fixture also checks admission and credential placement, a checkpoint
before every remote write, recovery of an interrupted audit on the saved GUID,
reconciliation without resubmission after a lost prepare or import response,
and failure before any write when the project response omits `archived`. The
tier rows are synthetic scenarios, not observations of those editions.

**Assumptions (not verified):**

- `GET /projects/:id` accepts a URL-encoded path and returns a boolean
  `archived`; `POST /projects/:id/unarchive` is idempotent and needs the Owner
  role or an administrator. `merge_requests_template` and
  `approvals_before_merge` are Premium and Ultimate only, and
  `only_allow_merge_if_all_status_checks_passed` is Ultimate only. Source:
  [GitLab projects API](https://docs.gitlab.com/api/projects/).
- The unarchive call needs a token with the `api` scope; `read_api` grants read
  access only. The scope page does not map scopes to endpoints. Source:
  [GitLab token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/).
- GitLab.com limits authenticated API traffic to 2,000 requests per minute per
  user and single-project requests to 400 per minute, and caps exports at
  40 GiB. How gl-exporter behaves under these limits is unknown. Source:
  [GitLab.com rate limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/),
  [GitLab.com settings](https://docs.gitlab.com/user/gitlab_com/).
- `ghe-migrator prepare` prints a Migration GUID used by `conflicts`, `map`,
  `import`, `audit -s failed_import,failed_map,failed_rename,failed_merge` and
  `unlock`. The suite's CSV output and audit rows are hand-written to that
  description. Source:
  [Migrating data to GitHub Enterprise Server](https://docs.github.com/en/enterprise-server@3.17/migrations/using-ghe-migrator/migrating-data-to-github-enterprise-server),
  a page for a discontinued GHES release; it does not mention GitLab.
- gl-exporter's own documentation was not reachable, so its supported GitLab
  editions, its GitLab.com support, the API calls it makes and its archive
  layout are unconfirmed. The fixture archive follows the ghe-migrator layout
  the Bitbucket exporter path already reads: root model manifests and a bare
  repository under `repositories/`. The 1.7.17 pilot noted in
  [configuration](../../../docs/configuration.md) found a bare `HEAD` naming a
  missing branch, so the default branch after import remains unverified.
- GHES is assumed to ignore manifests it does not model. The Ultimate failure
  scenario only shows that a reported audit failure stops the dashboard before
  unlock; it does not show what GHES does with that data.

**Destination gap:** no sanitized recording of gl-exporter, `ghe-migrator` or
GHES API output exists here, and no run imported into a live appliance. No
GitLab-to-GHES route is verified.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file tests/providers/gitlab/ghes-migration.test.ts
```
