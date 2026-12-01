# GitLab migration evidence

The [route matrix](../../../docs/route-matrix.md#gitlab-evidence) separates
route support from evidence. Every suite below is offline and hand-authored;
none is a recording, and none verifies GHEC or GHES acceptance or migrated-data
fidelity.

| Suite | Route | Evidence |
| --- | --- | --- |
| [`self-managed-migration.test.ts`](self-managed-migration.test.ts) | `glee → ghec` | Synthetic CE, EE Free, Premium and Ultimate exports handed byte-for-byte to a local upload callback |
| [`hosted-migration.test.ts`](hosted-migration.test.ts) | `gl → ghec` source | Token stays on GitLab.com, redirects fail, 401/403/404/429 fail before any write, a gateway failure on create needs reconciliation |
| [`hosted-to-ghec.contract.test.ts`](hosted-to-ghec.contract.test.ts) | `gl → ghec` | Wire double: one in-process router serves `gitlab.com`, `api.github.com` and `uploads.github.com` and fails any other origin |
| [`ghes-migration.test.ts`](ghes-migration.test.ts) | `gl`, `glee → ghes` | Synthetic gl-exporter, SSH and `ghe-migrator` output for GitLab.com and the four tiers |

The wire double runs the production executor, client, archive upload, importer
mutations, monitor, recovery and SQLite store; poll delays, retries, archive
limits, target credentials, the migration-log fetch and recovery scope checks
are substituted. The only live
source evidence is the scheduled [CE harness](compose.yml) (`19.2.11-ce.0`),
which exports a project and checks the bundle; it is not the provenance of
these fixtures.

**Assumptions** from the [project export](https://docs.gitlab.com/api/project_import_export/),
[projects](https://docs.gitlab.com/api/projects/),
[token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/),
[GitLab.com limits](https://docs.gitlab.com/user/gitlab_com/rate_limits/),
[GEI migrations](https://docs.github.com/en/graphql/reference/migrations) and
[`ghe-migrator`](https://docs.github.com/en/enterprise-server@3.17/migrations/using-ghe-migrator/migrating-data-to-github-enterprise-server)
documentation, none observed:

- GitLab.com serves the export download directly; a redirect fails the run.
  Exports stay downloadable while recovery re-polls them; token scope, rate,
  size and retention limits are unconfirmed.
- Archives of 100 MiB or less use one undocumented `gei/archive` upload. GHEC
  receives a `GITLAB` source with only `gitArchiveUrl` and a placeholder token.
- Unarchive needs the `api` scope and the Owner role or an administrator. gl-exporter's GitLab.com
  support and layout are unconfirmed, and its default branch after import is
  unverified. GHES is assumed to ignore manifests it does not model.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file tests/providers/gitlab
```
