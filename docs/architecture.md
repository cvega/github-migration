# Architecture

The dashboard inventories sources, records destination identity decisions and
runs migrations. The dashboard and repository-analysis worker share SQLite.
The worker leases Git analysis jobs. The dashboard owns migration dispatch.

## Profile flow

Profile runs gather provider inventory and repository signals, persist
normalized results, and evaluate migration readiness. GitHub uses organization
and repository crawls; GitLab, Bitbucket Data Center and Bitbucket Cloud use their provider adapters
to discover projects and collect project metrics. The profile domain owns the
run lifecycle and analysis in both cases.

```mermaid
sequenceDiagram
	actor Operator
	participant API as Profile API
	participant Profile as Profile service
	participant Provider as Source provider
	participant DB as SQLite
	participant Events as Profile events

	Operator->>API: Start profile
	API->>Profile: Create running profile
	Profile->>Provider: Discover inventory and collect signals
	loop Projects and repositories
		Provider-->>Profile: Normalized observations
		Profile->>DB: Persist inventory, metrics, and findings
		Profile->>Events: Publish progress
	end
	Profile->>DB: Persist summary and terminal state
	Profile->>Events: Publish terminal frame
	Events-->>Operator: Stream progress and result
```

### Repository analysis

After a GitHub profile completes, the operator can start a separate repository
analysis run. Durable jobs clone each non-empty repository into the analyzer
workspace, collect normalized Git and LFS evidence, and persist immutable
results. The profile page can cancel a run or retry an individual failed job.
Before obtaining credentials, the worker checks the recorded GitHub instance and
repository against the current profile scope. Only the current, unexpired claim
attempt may renew its lease or publish a result or failure. A malformed LFS
inventory fails the analysis rather than recording zero pointers.

The analyzer runs as a separate process with the same `DATA_DIR` and its own
temporary `ANALYSIS_DIR`. GitHub batch creation requires successful analysis
for each selected repository that has profile warnings or blockers; clear
repositories remain eligible without it. GitLab and Bitbucket migrations
do not use this gate.

## Mappings

Administrators use Mappings at `/mannequins` to approve decisions individually
or import them from CSV. Profile-derived drafts use private people and team
observations from the admitted source instance and repositories. An incomplete
inventory produces an incomplete draft. Saving a decision and applying it to a
destination are separate operations.

On GHEC, Refresh checks saved approvals against GitHub. Administrators use
Send on a ready row to invite its member. The dashboard matches organization mannequins to approved logins or
IDs, checks for an active destination member and records invitation attempts.
An ambiguous match needs review. Check an uncertain invitation on GitHub
before sending another. A reclaim attributes historical activity.

On GHES, a source user maps to an existing active or suspended account.
User decisions apply on that GHES instance. Team merges require
approval for the target organization and team. The importer rechecks conflicts
after applying mappings because a repository rename can reveal further conflicts.

## Migration pipeline

Admission validates the configured source, exact destination, credential scope
and request options. Single runs, batch members and restarts share the queue.
Source edition and target select the executor. For the strength of the evidence
behind each route, see the [route matrix](route-matrix.md).

<!-- BEGIN GENERATED: support-matrix -->
| Source | Target | Executor |
|---|---|---|
| GitHub | GitHub Enterprise Cloud | `github-api` |
| GitHub | GitHub Enterprise Server | Not supported |
| GitLab | GitHub Enterprise Cloud | `gitlab-native` |
| GitLab | GitHub Enterprise Server | `gitlab-ghes` |
| Bitbucket Data Center | GitHub Enterprise Cloud | `bitbucket-server-native` |
| Bitbucket Data Center | GitHub Enterprise Server | `bitbucket-server-ghes` |
| Bitbucket Cloud | GitHub Enterprise Cloud | `bitbucket-cloud-archive` |
| Bitbucket Cloud | GitHub Enterprise Server | `bitbucket-cloud-ghes` |
<!-- END GENERATED: support-matrix -->

GitHub cloud sources submit directly to the GHEC importer. A GHES source first
exports Git and metadata archives. GitLab uses project export for GHEC and
gl-exporter for GHES. Bitbucket Data Center uses native export and pinned SFTP
for GHEC and an external exporter for GHES. Bitbucket Cloud builds one archive
from Git and REST metadata for either target.

### Run lifecycle

<!-- BEGIN GENERATED: migration-lifecycle -->
**Migration states:** `queued`, `pending`, `running`, `cancelling`, `succeeded`, `failed`, `cancelled`, `reconciliation_required`, `awaiting_verification`.

**GHEC observation phases:** `QUEUED`, `PENDING_VALIDATION`, `EXPORTING`, `IMPORTING_GIT`, `IMPORTING_METADATA`, `SUCCEEDED`, `FAILED`, `UNKNOWN`.
<!-- END GENERATED: migration-lifecycle -->

Queued jobs wait for capacity. A transactional claim moves an eligible job to
pending, and executor progress moves it to running. At most ten runs execute
at once. A cancellation request can move an active run to cancelling while
the executor settles. A run token prevents a retired attempt from updating a
newer one, and settling work continues to occupy its slot.

GHES work is serialized on the appliance. A held GHES run can block queued
siblings while GHEC runs continue. Batch membership records the source and
target identities of each repository. It does not start a second scheduler.

A completed mapping check, a rejected mapping row or a completed verification
that finds a mismatch can leave an import in **Needs review**. When its executor
settles, the dashboard records the final check and release time against that
attempt, appliance and GUID. The queue can then admit an independent import.
Review, checkpoints and repository locks remain in place. Continuing a prepared
shared import requires a new queue claim and invalidates the previous release
before contacting GHES. Interrupted or ambiguous work keeps its hold. Earlier
review rows receive no automatic release. The appliance still enforces its own
execution lock.

### GHES imports

<!-- BEGIN GENERATED: ghes-import-phases -->
**GHES import phases:** `pending`, `exporting`, `archive_ready`, `archive_review`, `transferring`, `preparing`, `mapping`, `mapping_review`, `importing`, `auditing`, `awaiting_verification`, `unlocking`, `restoring_grants`, `succeeded`, `failed`, `cancelled`, `reconciliation_required`.
<!-- END GENERATED: ghes-import-phases -->

Single and shared GHES imports can opt into a verification hold at admission.
After the import passes its audits, destination readbacks and grant checks, the
job records the GUID, exact destination and ordered repositories, checked
archive, mapping evidence and pending grants. The members then wait in
`awaiting_verification`. The appliance slot becomes available to later imports
when the run settles. The dashboard keeps the destination locked, retains the
archive and any source lock it owns. A held job stays out of ordinary recovery,
restart, cancellation and history pruning.

An authenticated administrator or the assigned operator who started the entire
import can approve the exact saved GUID, destination, attempt and ordered
membership. Operators need current migration permission on each member's exact
route. The approval records the actor and time. An approved job can wait for the
appliance or survive a dashboard restart. The shared queue rechecks the approver,
destination and every member's current authorization at dispatch and again after
connecting to GHES, when it records the send claim for unlock. If unlock cannot
start and the checkpoint still proves no send was claimed, the import stays held
and requires a fresh approval. A lost result after the send claim requires
reconciliation. An acknowledged unlock is followed
by restoration and readback of the saved team grants. Grant failures are recorded
separately from an unconfirmed unlock.

Successful shared GHES imports queue missing destination counts in the same
transaction that settles their members. The dashboard collects them separately
from migration dispatch, one repository at a time, with background API requests
spaced at least one second apart. A destination rate-limit response pauses
background reads for that destination across restarts. The worker records an
observation timestamp and writes only to the same completed migration.
Statistics aggregate stored observations and keep unavailable counts distinct
from measured zero.

The dashboard transfers the archive over host-key-pinned SSH and prepares it
with `ghe-migrator`. The GUID identifies this prepared migration. If users or
teams need decisions, the run stops before import, names the missing mappings,
and records pending entries in Mappings. After approval, an explicit restart
rechecks conflicts for the prepared archive. An unresolved conflict after the
bounded mapping passes also stops import.

After import the executor audits and unlocks the repository. In direct mode,
finalization can resume on the saved GUID. A failed count lookup leaves the import successful
with counts unavailable. A later count read is timestamped separately from the
completion snapshot.

## Concurrency and recovery

The dashboard holds an exclusive lock in its data directory. Startup classifies
interrupted work using the saved route, authorization, credential mode and
checkpoints. Dispatch revalidates the admitted source and destination and the
current operator grant before handing a job to an executor.

| Durable evidence | Next action |
|---|---|
| Queued with recoverable server credentials and approved options | Re-enter the shared queue. |
| Acknowledged native export before target submission | Resume the saved export when the route permits. |
| Acknowledged GHEC import ID | Monitor that import by ID. |
| GHEC submission started without an acknowledged ID | Require reconciliation before another submission. |
| GHES prepare, mapping or import with unknown remote outcome | Preserve the GUID when available and require administrator review. |
| Direct GHES import acknowledged and audit or unlock interrupted | Continue finalization on the same GUID when eligible. |
| Dashboard disconnected from the local GHES runner | Preserve the checkpoint and review state. Recheck the exact command for scheduler capacity only. |
| Interrupted local work with no resumable credentials or remote work | Record failure. |

**Needs review** is the display name for `reconciliation_required`. A timeout,
abort or lost response can follow a successful remote write. Administrators
inspect remote state and confirm inactivity with the exact target organization
and repository. This can release the appliance hold. If the GHES import outcome
is still unknown, restart admission continues to refuse resubmission.

When the [local runner](../scripts/ghes-runner/README.md) owns a command, the
dashboard saves its binding before submission. A connected result consumes
that binding before a later operation can start. If the dashboard loses the
result, it asks the runner to fence delayed starts and report the outcome.
Only a matching completion, fenced non-start or verified offline confirmation
can free the slot. The dashboard never infers success, repeats the command or
advances the checkpoint from that receipt. Dashboard review actions cannot
override this hold. Lost runner SSH replies require independent verification.

Releasing capacity lets independent batches run while the affected import
stays in `reconciliation_required`. Queued work in the same serialized batch
may remain paused. An authenticated administrator can acknowledge the exact
runner release from the shared import card or, when grouping is off, from the
repository's row in the serialized batch. The confirmation lists the affected
destinations and records the administrator and time.
Acknowledgement removes that import's batch hold. The import still requires
manual reconciliation on GHES, and its checkpoint, history and any existing
locks remain in place. Any other batch holds still apply.

If the dashboard consumes a connected runner result and crashes with the
checkpoint still at `preparing`, `auditing` or `unlocking`, recovery also
requires manual reconciliation. The dashboard cannot replay the command
from the saved phase or GUID.

## Real-time progress

Migration events persist in SQLite. Administrator SSE clients replay from a
numeric cursor and subscribe to new events. Operator detail requests return
scoped recent history. Profile runs persist terminal state before publishing the
last progress frame. For event and download formats see the [API reference](api.md).

## Authentication

The request hook resolves the session cookie into request locals. SQLite stores
Argon2id password hashes and revocable session-token digests. A grant pairs one
source provider, instance and namespace with one target profile, instance and
organization. Several grants remain distinct. Inventory visibility and
permission to migrate are separate, and job mutations also check ownership.

Migration sources and destinations use credentials configured for their selected
connections. Profile collection, analysis and Mappings use server credentials.
Recovery retains approved nonsecret options. Administrative actions and migration
commands leave audit events. See [configuration](configuration.md) for credential settings.

## Persistence

SQLite runs in WAL mode with foreign keys enabled. On an empty database, the
dashboard or analysis worker creates all domain schemas and records their
baselines in one immediate transaction. On reopen, both processes check the
exact set of domain versions and the presence of each durable table. An
incompatible store requires a fresh data directory. After validation, the
dashboard recovers interrupted work and prunes retained history.

<!-- BEGIN GENERATED: durable-tables -->
| Table | Purpose | Notes |
|---|---|---|
| `app_schema_versions` | Per-domain schema versions | Startup requires exactly the current auth, migrate, and profile baselines |
| `app_users` | Dashboard user identities and credentials | Usernames are unique case-insensitively; passwords are stored as Argon2id hashes |
| `app_sessions` | Revocable dashboard sessions | Stores SHA-256 token digests, never raw cookie values |
| `auth_login_attempts` | Persistent sign-in throttling | Counts pending and failed sign-in attempts by username and client address |
| `audit_events` | Authentication and operator action attribution | Stores actors and resources without credentials or session tokens |
| `self_service_routes` | Exact source-to-destination routes available for delegation | Identities include the source provider and instance, not an ephemeral profile run |
| `self_service_grants` | Named operator assignments | Grants inventory access with a separate migration permission |
| `target_people_who_left` | Mapping choice for people who left | Scoped to one GHES target connection and API instance. An absent row means unset. |
| `target_visibility` | Allowed and preselected repository visibility | Scoped to one target connection and API instance |
| `target_organizations` | Administrator-listed migration destinations | Organization logins belong to one target connection and API instance; listing grants no access |
| `saml_configurations` | Draft and active SAML trust | Exact tested revisions |
| `saml_account_links` | Administrator-linked SAML identities | Exact issuer, subject selector and subject matching |
| `saml_login_transactions` | Single-use SAML request correlation | Stores browser and RelayState digests |
| `saml_assertion_replays` | SAML assertion replay prevention | Stores assertion identifier digests until expiry |
| `saml_request_limits` | Bounds anonymous SAML requests | Expiring counters keyed by address digest |
| `saml_test_attempts` | Administrator-visible SAML draft test results | Bounded, actor-scoped outcomes with no assertion data |
| `dry_run_exports` | Temporary GitLab dry-run exporter cleanup checkpoints | Records the exact owned container and configured local archive storage before exporter submission. Removed after confirmed container and file cleanup |
| `dry_run_results` | Completed batch readiness checks | Owner-scoped selections with admitted nonsecret launch options, route and repository observations including project share status, with private archive-derived mapping keys when available |
| `migrations` | One row per repository migration, including the admitted membership digest for owned shared imports | Includes batch ID, source provider, native and GitHub checkpoints, state, pipeline step, configured target auth mode, request options, private GitLab role observations bound to the admitted GHES project and profile run, counts, timestamps, and pending background destination count observations |
| `destination_count_cooldowns` | Destination API rate-limit pauses for background count reads | Stores the next allowed request time per destination API URL across restarts |
| `events` | Append-only migration event log | Replayed for SSE catch-up |
| `ghes_import_jobs` | Durable exporter-to-GHES import state | Stores exporter identity, archive path and hash, missing Bitbucket team grants, ghe-migrator GUID, required team audit, source lock state, phase (including a shared import paused for mapping decisions), pre-unlock verification evidence, approval and unlock send claim, failure reason, and the appliance attempt and its acknowledged review stop or detached runner binding, checkpoint and inactivity receipt. Shared runner commands capture ordered membership; an administrator acknowledgement records the exact group and release with actor ID, username and time |
| `ghes_batch_grouping` | Grouping choice for eligible GHES batches | Saved with the first admitted member and retained until the last member is deleted |
| `migration_batch_items` | Durable batch membership | Enforces unique source and target identities per batch and records ordered shared GHES import membership and pre-upload archive check results, excluded members, and the prior checkpoint for a fresh export |
| `migration_identity_mappings` | Approved source-to-target identity decisions | Scoped by source origin, target API, source kind, and source identity, and by organization for team merges and mannequins; a GHES user decision applies to the whole instance. Each decision maps a user or imports a team with exported access or merges it into an existing one. A target organization can have one approval per mannequin login or node ID across source origins. Mannequin mappings added through the panel retain the configured source label. GHEC approvals retain the last reclaim status and observation time |
| `profile_queue` | Namespaces awaiting a profile run | One pending entry per provider, source API URL and namespace; dispatch failures are retained until retried |
| `profile_runs` | Profile lifecycle and rollups | Stores provider, namespace, counters, API calls, timestamps, and terminal failure |
| `profile_target_name_exceptions` | Resolved migration target names | One entry per completed-run repository whose target differs from its source leaf |
| `profile_repos` | Repository analysis within a profile | Idempotent per run and repository; queried in filtered pages |
| `profile_source_inventories` | Provider-neutral inventory summary | One normalized summary per profile run |
| `profile_source_inventory_projects` | Source inventory projects | Ordered projects with private identity evidence, including observed GitLab roles and project shares, separate from public inventory |
| `profile_source_project_profiles` | Provider-specific project profiles | Stores normalized per-project profile payloads keyed to inventory rows |
| `profile_repository_analysis_runs` | Repository analysis lifecycle and rollups | One nonterminal child run per completed GitHub profile |
| `profile_repository_analysis_jobs` | Durable repository analysis queue | One leased job per selected repository and analysis run |
| `profile_repository_analysis_results` | Immutable repository analysis evidence | Normalized Git metrics and bounded artifacts per job attempt |
| `profile_repository_analysis_lfs_pointers` | Historical LFS pointer evidence | Normalized OIDs, sizes, and representative paths per analysis result |
<!-- END GENERATED: durable-tables -->

There is no separate batch aggregate table. Migrations carry `batch_id`, while
`migration_batch_items` enforces durable source and target identity within a
batch. Profile inventories store metadata separately from ordered project rows
so large profiles can be filtered and paginated without loading one unbounded
JSON payload.

## Domain boundaries

Application services compose core and the source, profile and migrate domains.
Domains declare ports for cross-domain behavior and application adapters supply
their implementations. Core owns shared infrastructure. Each domain owns its
durable schema and the schema composition root registers them at startup.
Routes expose approved client-safe data. See the [code map](code-map.md)
for implementation owners and [provider contracts](provider-contracts.md)
for collection scope and evidence quality.
