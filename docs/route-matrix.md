# Migration route matrix

The route labels identify source offerings. `ghec` means GitHub Enterprise
Cloud, `ghes` means GitHub Enterprise Server, `bb` means Bitbucket Cloud,
`bbdc` means Bitbucket Data Center, `gl` means GitLab.com, and `glee` means
self-managed GitLab, including Community Edition. The built-in GHEC destination
uses GitHub.com. The toolkit has no configurable GHE.com target profile.
[Target profiles](../src/lib/server/core/targets.ts)

**Supported** means admission and dispatch implement the path, subject to
configuration, credentials and scope. **Paused** means admission and dispatch
block the path even if its implementation remains in the tree. **Unsupported**
means the source offering has no adapter or the route has no implementation.
The provider registry keys GitLab by family, so GitLab.com shares the same route
selection as a self-managed instance. GitHub.com and GHES also share a provider
key, with source URL classification selecting archive behavior. The Bitbucket family selects its Cloud or Data Center executor by the admitted source URL.
[Source IDs](../src/lib/source/types.ts),
[source capabilities](../src/lib/source-provider.ts),
[target support](../src/lib/migration-target.ts),
[server adapters](../src/lib/server/application/adapters/source-providers.ts),
[readiness](../src/lib/server/application/capabilities.ts),
[admission](../src/lib/server/application/migration-policy.ts),
[dispatch and resume](../src/lib/server/migrate/executors/registry.ts)

## Support evidence levels

- **Contract-tested** — Synthetic offline tests for the route pass.
- **Recorded** — Tests for the route replay a real captured provider response.
- **Verified** — The route ran end to end and the destination was checked against the source.

Availability describes what the toolkit can dispatch. A dash means no route-specific
contract evidence meets these levels. Live source-only checks and shared component
tests are described below. Casey assigns verified after checking a real migration.

## Routes

| Route | Availability | Support level | Source adapter and executor | Evidence and gap |
| --- | --- | --- | --- | --- |
| `ghec → ghec` | Supported for GitHub.com sources and targets | [Contract-tested](../src/lib/server/migrate/executors/github-to-ghec-cloud-contract.test.ts) | `github` → [`github-api`](../src/lib/server/migrate/executors/github-to-ghec.ts), using the direct cloud migration path | [Offline cloud executor, synthetic contract and browser coverage](#github-evidence). No recorded or live GitHub.com-to-GitHub.com migration contract. GHE.com source classification exists, but compatibility with this GitHub.com target is unverified. |
| `ghes → ghec` | Supported for eligible GHES sources | [Contract-tested](../tests/providers/github/ghes-to-ghec.contract.test.ts) | `github` → [`github-api`](../src/lib/server/migrate/executors/github-to-ghec.ts), using GHES Git and metadata archives | [Offline GHES export and recovery coverage](#github-evidence). No live GHES export-to-GHEC import contract to verify archive transport and migrated data. |
| `bb → ghes` | Supported for the configured Cloud workspace | [Contract-tested](../tests/providers/bitbucket/cloud/ghes.test.ts) | `bitbucket-cloud-ghes` transfers the shared Cloud archive to GHES over SCP and imports it with `ghe-migrator`. | Live GHES archive acceptance and source-to-destination fidelity remain unverified. [Synthetic archive coverage and assumptions](../tests/providers/bitbucket/cloud/README.md) |
| `bb → ghec` | Supported for the configured Cloud workspace | [Contract-tested](../src/lib/server/migrate/executors/bitbucket-cloud-to-ghec.test.ts) | `bitbucket-cloud-archive` builds a combined Git and REST metadata archive for GHEC. | [Synthetic archive contents, assumptions and omissions](../tests/providers/bitbucket/cloud/README.md). No recorded or live destination comparison. |
| `gl → ghes` | Supported when GitLab.com is the configured source and the GHES exporter settings are present | [Contract-tested](../tests/providers/gitlab/ghes-migration.test.ts) | `gitlab` → [`gitlab-ghes`](../src/lib/server/migrate/executors/gitlab-to-ghes.ts), using gl-exporter, SCP and `ghe-migrator` | [Synthetic hosted exporter-to-GHES contract](#gitlab-evidence). No recorded GitLab.com, gl-exporter or `ghe-migrator` exchange and no live GHES import. Whether gl-exporter supports GitLab.com, its behavior under GitLab.com limits, and migrated data fidelity are unverified. |
| `gl → ghec` | Supported when GitLab.com is the configured source | [Contract-tested](../tests/providers/gitlab/hosted-to-ghec.contract.test.ts) | `gitlab` → [`gitlab-native`](../src/lib/server/migrate/executors/gitlab-to-ghec.ts), using project export and the GHEC archive importer | [Synthetic hosted export, GHEC upload, import and crash-recovery contract](../tests/providers/gitlab/hosted-to-ghec.assumptions.md), with [offline GitLab.com client and discovery coverage](#gitlab-evidence). No recorded or live GitLab.com, GitHub-owned storage or GHEC exchange. GitLab.com export permissions, limits, download behavior and retention, and GHEC acceptance of hosted archives, remain unverified. |
| `bbdc → ghes` | Supported | [Contract-tested](../src/lib/server/migrate/executors/bitbucket-to-ghes.test.ts) | `bitbucket-server` → [`bitbucket-server-ghes`](../src/lib/server/migrate/executors/bitbucket-to-ghes.ts), using the external exporter, SSH transfer and `ghe-migrator` | [Offline checkpoint, queue and seeded browser coverage plus a live source profile contract](#bitbucket-data-center-evidence). No live exporter-to-GHES import contract. The [manual pilot](bitbucket-datacenter-to-ghes.md) describes validation an operator can perform. |
| `bbdc → ghec` | Supported | [Contract-tested](../tests/providers/bitbucket/native-ghec.test.ts) | `bitbucket-server` → [`bitbucket-server-native`](../src/lib/server/migrate/executors/bitbucket-to-ghec.ts), using native export, shared-home SFTP and the GHEC archive importer | [Offline export checkpoint and recovery coverage plus a live source profile contract](#bitbucket-data-center-evidence). No live native export, SFTP retrieval or GHEC import contract. |
| `glee → ghes` | Supported when the GHES exporter settings are present | [Contract-tested](../tests/providers/gitlab/ghes-migration.test.ts) | `gitlab` → [`gitlab-ghes`](../src/lib/server/migrate/executors/gitlab-to-ghes.ts), using gl-exporter, SCP and `ghe-migrator` | [Synthetic CE and EE tier exporter-to-GHES contracts](#gitlab-evidence). The tier scenarios are synthetic, not provider builds. No live gl-exporter run against an EE tier and no live GHES import or target fidelity evidence; the default branch after import is unverified. |
| `glee → ghec` | Supported | [Contract-tested](../tests/providers/gitlab/self-managed-migration.test.ts) | `gitlab` → [`gitlab-native`](../src/lib/server/migrate/executors/gitlab-to-ghec.ts), using project export and the GHEC archive importer | [Offline executor and live self-managed CE source export coverage](#gitlab-evidence). No live archive upload-to-GHEC import contract or live EE tier coverage. |

## Test evidence

The [capability tests](../src/lib/server/application/capabilities.test.ts) check
configuration blockers and the source families that can target GHES. The
[admission tests](../src/lib/server/application/migration-policy.test.ts) cover
configured source URL and credential scope checks. The
[registry tests](../src/lib/server/migrate/executors/registry.test.ts) assert
run and resume selection for five provider/target pairs. These are offline.

The only checked-in live source contracts for these offerings are for
self-managed GitLab and Bitbucket Data Center. Their scheduled or manually
triggered workflows target disposable source instances. Neither validates a
completed migration into a live destination. The offline `provider-fixtures`
gate checks fixture inputs and module loading. Seeded browser tests check the
dashboard workflow or rendering. [Provider contract verification](provider-contracts.md#verification)

### GitHub evidence

- **Cloud offline.** The [executor tests](../src/lib/server/migrate/executors/github-to-ghec.test.ts)
  cover source archival reporting, reconciliation after ambiguous start and
  resumed monitoring of an acknowledged import. [Archive tests](../src/lib/server/migrate/github/exports.test.ts)
  assert that cloud sources skip archive transport. The [new migration browser workflow](../tests/e2e/new-migration.e2e.ts)
  checks destination and source-handling choices. The
  [source adapter tests](../src/lib/source-provider.test.ts) cover GHE.com hostname
  classification only as part of the URL behavior.
- **Cloud synthetic contract.** The [cloud contract tests](../src/lib/server/migrate/executors/github-to-ghec-cloud-contract.test.ts)
  run the executor, importer submission, monitor, checkpoint persistence,
  recovery classification and settlement against an in-memory store. Only the
  GHEC GraphQL transport, the REST existence and count lookups and the poll
  delay are substituted. They assert one source registration and one
  submission with no archive URLs and no GHES version check. They also assert
  that the import ID is stored before monitoring, that an acknowledged import
  is monitored by that ID without resubmission, and that
  `ghec_starting` without an ID requires reconciliation while earlier cloud
  checkpoints fail without a remote write. Recovery keeps the approved nonsecret
  options and admitted identity and does not retry source archival. Migrated-data
  evidence is the stored source and target counts: a failed or unobservable
  import records no target counts, and counts that cannot be read stay unknown,
  not zero. One test characterizes a GHE.com source taking the cloud path; it
  records current behavior and does not establish support.
- **Recording gap.** Every provider response in those tests is synthetic,
  written to the shape of the documented GraphQL schema. The repository has no
  sanitized recording of a GitHub.com or GHEC exchange, so none is claimed.
  Replacing the doubles with recordings, comparing source and target counts
  against a disposable target, and the GHE.com source contract remain open.
- **GHES source offline.** [Archive tests](../src/lib/server/migrate/github/exports.test.ts)
  check the toolkit's GHES 3.15 minimum, separate Git and metadata requests,
  polling, and direct archive passthrough origin checks. The
  [executor tests](../src/lib/server/migrate/executors/github-to-ghec.test.ts)
  verify reconciliation when one or both export writes may have succeeded.

### Bitbucket Data Center evidence

- **Offline.** The [inventory wire contract](../tests/providers/bitbucket/contract.test.ts)
  checks the project/repository paths, query and auth header against HTTP
  fixtures. For GHEC, the [executor tests](../src/lib/server/migrate/executors/bitbucket-to-ghec.test.ts)
  check that the export ID is persisted before polling, ambiguous export
  creation requires reconciliation, and acknowledged imports resume without
  another export. For GHES, the [executor test](../src/lib/server/migrate/executors/bitbucket-to-ghes.test.ts)
  rejects changed source configuration before export, the
  [import tests](../src/lib/server/migrate/ghes/import.test.ts)
  simulate export through import with durable checkpoints, and the
  [queue tests](../src/lib/server/migrate/runs/queue.test.ts) cover serialization
  and holding sibling work. The [seeded migration browser tests](../tests/e2e/migrate.e2e.ts)
  cover Bitbucket/GHES transport labels and migration detail presentation.
- **Live source only.** The [Bitbucket workflow](../.github/workflows/bitbucket-provider.yml)
  uses a licensed [Data Center fixture](../tests/providers/bitbucket/compose.yml).
  The [contract](../tests/providers/bitbucket/live.ts) checks paginated inventory
  and seeded commits, pull requests, branches, tags and forks. Its assertions
  stop at source discovery and profiling.

### GitLab evidence

- **Offline.** The [inventory wire contract](../tests/providers/gitlab/contract.test.ts)
  checks the group projects request, token header and normalized inventory.
  The [client HTTP tests](../src/lib/server/source/gitlab/client-http.test.ts)
  use a GitLab.com URL with fixture responses, and the
  [namespace discovery tests](../src/lib/server/application/adapters/namespace-discovery.test.ts)
  cover the hosted enterprise-group requirement. The
  [GHEC executor tests](../src/lib/server/migrate/executors/gitlab-to-ghec.test.ts)
  exercise checkpointed export through the shared importer with substituted
  I/O, ambiguous source export and monitoring an acknowledged import.
- **Live source only.** The [GitLab workflow](../.github/workflows/gitlab-provider.yml)
  uses a [self-managed CE fixture](../tests/providers/gitlab/compose.yml).
  The [contract](../tests/providers/gitlab/live.ts) checks inventory pagination,
  seeded metrics and a downloaded project export containing a Git bundle.
- **GHES synthetic contract.** The [GHES contract tests](../tests/providers/gitlab/ghes-migration.test.ts)
  run GitLab.com and self-managed CE Free, EE Free, EE Premium and EE Ultimate
  fixtures through the registered executor, the real exporter worker, SSH
  client, recovery policy and SQLite store. Only the GitLab fetch, container
  runtime CLI, SSH transport and target-count lookup are synthetic. Each
  edition checks admission and credential placement, a checkpoint before every
  remote write, a scoped exporter, a byte-identical archive on the appliance,
  mappings to the admitted GHES organization and repository, audit recovery on
  the same GUID, and reconciliation without resubmission after a lost prepare
  or import response. Premium and Ultimate add paid-tier fields; Ultimate adds
  a manifest GHES is synthetically shown failing to import, which stops before
  unlock. [Admission](../src/lib/server/application/migration-policy.test.ts),
  [grant](../src/lib/server/application/self-service/grants.test.ts),
  [capability](../src/lib/server/application/capabilities.test.ts) and
  [recovery](../src/lib/server/migrate/runs/recovery.test.ts) tests cover both
  editions. The [fixture README](../tests/providers/gitlab/README.md)
  lists the assumptions and the documentation consulted.

## Upstream product references

GitLab documents its project export API for hosted and self-managed offerings,
and GitHub documents both as sources for GitHub Enterprise Importer.
[GitLab project export API](https://docs.gitlab.com/api/project_import_export/),
[GitHub migration from GitLab](https://docs.github.com/en/migrations/using-github-enterprise-importer/migrate-from-gitlab/understand-migrations)

GitHub documents GitHub.com and GHES migrations to GHEC, and documents a
separate path between two data-resident enterprises.
[GitHub migrations between GitHub products](https://docs.github.com/en/enterprise-cloud@latest/migrations/using-github-enterprise-importer/migrating-between-github-products)

Bitbucket Cloud uses workspace endpoints in its v2 REST API. The toolkit's
self-hosted adapter uses the Bitbucket Server/Data Center project and
repository API. [Atlassian Bitbucket Cloud API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-workspaces/),
[self-hosted client](../src/lib/server/source/bitbucket/client.ts)
