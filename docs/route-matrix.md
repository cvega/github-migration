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
| `gl → ghec` | Supported when GitLab.com is the configured source | [Contract-tested](../tests/providers/gitlab/hosted-to-ghec.contract.test.ts) | `gitlab` → [`gitlab-native`](../src/lib/server/migrate/executors/gitlab-to-ghec.ts), using project export and the GHEC archive importer | [Synthetic hosted export, GHEC upload, import and crash-recovery contract](../tests/providers/gitlab/hosted-to-ghec.contract.test.ts), with [offline GitLab.com client and discovery coverage](#gitlab-evidence). No recorded or live GitLab.com, GitHub-owned storage or GHEC exchange. GitLab.com export permissions, limits, download behavior and retention, and GHEC acceptance of hosted archives, remain unverified. |
| `bbdc → ghes` | Supported | [Contract-tested](../src/lib/server/migrate/executors/bitbucket-to-ghes.test.ts) | `bitbucket-server` → [`bitbucket-server-ghes`](../src/lib/server/migrate/executors/bitbucket-to-ghes.ts), using the external exporter, SSH transfer and `ghe-migrator` | [Offline checkpoint, queue and seeded browser coverage plus a live source profile contract](#bitbucket-data-center-evidence). No live exporter-to-GHES import contract. The [manual pilot](bitbucket-datacenter-to-ghes.md) describes validation an operator can perform. |
| `bbdc → ghec` | Supported | [Contract-tested](../tests/providers/bitbucket/native-ghec.test.ts) | `bitbucket-server` → [`bitbucket-server-native`](../src/lib/server/migrate/executors/bitbucket-to-ghec.ts), using native export, shared-home SFTP and the GHEC archive importer | [Offline export checkpoint and recovery coverage plus a live source profile contract](#bitbucket-data-center-evidence). No live native export, SFTP retrieval or GHEC import contract. |
| `glee → ghes` | Supported when the GHES exporter settings are present | [Contract-tested](../tests/providers/gitlab/ghes-migration.test.ts) | `gitlab` → [`gitlab-ghes`](../src/lib/server/migrate/executors/gitlab-to-ghes.ts), using gl-exporter, SCP and `ghe-migrator` | [Synthetic CE and EE tier exporter-to-GHES contracts](#gitlab-evidence). The tier scenarios are synthetic, not provider builds. No live gl-exporter run against an EE tier and no live GHES import or target fidelity evidence; the default branch after import is unverified. |
| `glee → ghec` | Supported | [Contract-tested](../tests/providers/gitlab/self-managed-migration.test.ts) | `gitlab` → [`gitlab-native`](../src/lib/server/migrate/executors/gitlab-to-ghec.ts), using project export and the GHEC archive importer | [Offline executor and live self-managed CE source export coverage](#gitlab-evidence). No live archive upload-to-GHEC import contract or live EE tier coverage. |

## Test evidence

Capability, admission and registry tests cover route selection. Browser tests
exercise the dashboard workflow. Destination acceptance and migrated-data
fidelity require evidence from an end-to-end migration.

### GitHub evidence

GitHub.com tests exercise direct import, persisted import IDs and recovery
after a lost response. GHES source tests cover separate Git and metadata archive
requests. Both use synthetic transports. GHE.com source classification has a
characterization test, with compatibility still unverified.

### Bitbucket Data Center evidence

The disposable licensed Data Center harness checks source discovery and
profiling. Offline executor tests cover native export and SFTP for GHEC and
external export and checkpointed appliance import for GHES. The
[manual pilot](bitbucket-datacenter-to-ghes.md) describes destination checks.

### GitLab evidence

The disposable self-managed CE harness exercises inventory, profiling and
project export. GitLab.com and self-managed GHES tests use synthetic exporter
and appliance responses, including paid-tier scenarios. See the
[contract assumptions](../tests/providers/gitlab/README.md) and
[provider verification procedures](provider-contracts.md#verification).
