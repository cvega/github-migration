# Getting Started

The dashboard does three things: **Profile** a source so you know its size and
contents, **Map** source users and teams to the destination, and **Migrate**
repositories. For **Bitbucket Data Center → GHES**, follow the
[one-repository pilot](bitbucket-datacenter-to-ghes.md) instead of the start
command below.

## Start The Dashboard

You need Docker Compose, source credentials that read the repositories, and
target credentials with migration permissions.

```bash
cp .env.example .env
docker compose up -d --build --wait
```

Open `http://localhost:3000`. The example `.env` has no login; before sharing,
follow [Deployment](deployment.md#first-start). `docker compose down` keeps data.

## Configure Providers

Configure only your route ([variables](configuration.md)):

| Route | Source | Target | Also needed |
|---|---|---|---|
| GitHub → GHEC | GitHub PAT or App | GHEC PAT or App | — |
| GitLab → GHEC | GitLab token | GHEC PAT or App | `ARCHIVE_DIR` |
| Bitbucket Data Center → GHEC | Bitbucket username and password or token | GHEC PAT or App | Pinned source SFTP and `ARCHIVE_DIR` |
| Bitbucket Cloud → GHEC | Workspace, email, API token and expiry | GHEC PAT or App | `ARCHIVE_DIR` |
| GitLab → GHES | GitLab token and username | GHES site-admin PAT and SSH | `ARCHIVE_DIR`, `GITLAB_EXPORTER_IMAGE` |
| Bitbucket Data Center → GHES | Bitbucket username and password or token | GHES site-admin PAT and SSH | `ARCHIVE_DIR`, `BITBUCKET_EXPORTER_IMAGE` |
| Bitbucket Cloud → GHES | Workspace, email, API token and expiry | GHES site-admin PAT and SSH | `ARCHIVE_DIR` |

GitHub → GHES is not supported; see the [route matrix](route-matrix.md). Apply
changes while idle with `docker compose up -d --wait`, then check **Setup → Targets**.

## Give Operators Access

Administrators add users in **Manage users**. On a user's **Migration access**,
pick a source, check destinations, choose **View only** or **View and migrate**,
and select **Assign destinations**. Sources are namespaces from completed
profiles. An account without assignments sees nothing.

**Manage targets** lists organizations per connection (Cloud or Server); add one
with **Add target**. Listing grants nobody access. A route outside the deployment
allowlists can only be **View only**; widen the allowlist, never remove it.

## Profile

Choose **Profile → New profile**, pick the source, then either select a single
namespace (use **Discover namespaces** to find it) or **Entire enterprise**, and
**Start profile**. Enterprise discovery queues each namespace and survives a
restart. Coverage is limited to the credential and scope, and data a provider
did not return shows as unavailable or "At least", never zero. For GitHub, a
batch from a profile needs successful
[repository analysis](deployment.md#repository-analysis) for selected
repositories with warnings or blockers. A non-empty repository whose
branch-rule or release-asset scan was incomplete also needs it, even with zero
findings. Start analysis from the report.

## Map Identities

Open **Mappings** as an administrator; it lists saved decisions. Use **Add user
mapping**, **Add team mapping** (GHES only) or **Import CSV**. Mappings can be
saved before the target user or mannequin exists.

- **GHES** applies mappings while preparing the import. For each user, choose
  **Map to** an existing login or **Keep separate** to create a new suspended
  user. Merge a team into an existing team or create it with its exported members and repository access. If a needed decision
  is missing, the run stops before import and names it; save it and restart.
  User decisions apply across the GHES instance; team decisions apply to one
  organization.
- **GHEC** creates mannequins during import; reclaim them afterwards as below.
  Mannequin mappings apply to one organization.

### CSV files

Choose **Export CSV**, edit it, and import it with the same header and column
order (up to 5,000 rows).

| Mapping | CSV header |
|---|---|
| GHES users | `source,source_username,ghes_username,decision` |
| GHES teams | `source,source_group,organization,ghes_team,decision` |
| GHEC mannequins | `source_identity,target_username` |

- GHES users: keep the exported `source` label and username. Put an existing
  login in `ghes_username` with `decision` blank or `map`, or a new login with
  `keep_separate`. Leave the target blank to stay undecided.
- GHES teams: keep `organization`. Set `ghes_team` to an existing slug with decision `map`, or to the exported slug with decision `create`.
  A blank `ghes_team` leaves that row undecided and it is skipped.
- GHEC: choose **Mannequin login** or **Mannequin node ID** as the identity
  type, put that value in `source_identity`, and the GitHub login that should
  reclaim it in `target_username`. For Enterprise Managed Users, include the
  `_shortcode` suffix. Every row needs a target: one blank or invalid row
  rejects the whole file and nothing is saved.

### Reclaim GHEC mannequins

With the GHEC target and an organization selected on the **Users** tab:

1. Choose **Refresh**. The dashboard checks the mannequins in every configured
   organization on the target and shows each row's status with the UTC time of
   the check. Until then a row reads **Status not checked yet**.
2. Review the statuses:
   - **Ready to invite**: exactly one unclaimed mannequin matched and the target
     user is an active organization member.
   - **Mapped · ready to invite after import**: no mannequin exists yet.
   - **Invitation sent · waiting for them to accept**, **Claimed their history**,
     **Claimed by @login**: GitHub's current state.
   - No status: the mannequin matched more than one mapping, or the user is not
     an active member yet.
3. Choose **Send invitations (N ready)**. Only rows the last refresh marked ready
   are sent. Each is rechecked first; anything that changed is skipped and
   counted. Statuses refresh afterwards.

GitHub owns acceptance; refresh later to see who claimed. Rejected invitations
are not detected. For **Invitation may have been sent**, see
[Troubleshooting](troubleshooting.md#an-invitation-may-have-been-sent).

## Migrate

From a profile's **Build migration plan**, select repositories, confirm one
destination and the target names, and **Launch batch**; or choose
**New migration** for a single repository or manual batch. Resolve readiness
errors before launch. For GitHub sources, **Keep source unlocked** leaves the
source writable; **Lock and archive source** locks each source during migration
and archives it after success.

Extra work queues and starts automatically; the detail page shows the pipeline
and event log. **Review required** means an unknown remote outcome; read
[Troubleshooting](troubleshooting.md#a-migration-requires-confirmation) first.

**Statistics** summarizes attempts and failure reasons; **Print or save PDF**
exports it.
