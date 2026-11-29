# GitLab.com to GHEC contract assumptions

[`hosted-to-ghec.contract.test.ts`](hosted-to-ghec.contract.test.ts) is the
offline route contract for `gl → ghec` (synthetic hosted-to-GHEC fixture set
v1). **Every GitLab.com, GitHub-owned storage and GHEC response in it is
hand-written. Nothing was recorded or sanitized from a real exchange, and no
request leaves the process.** The archive is the locally generated fixture
from [`self-managed-migration.fixture.ts`](self-managed-migration.fixture.ts).
The suite does not mark the route verified.

## What runs for real

Production code runs against a SQLite store: the registered `gitlab-native`
executor, `GitLabClient`, bounded archive download, the GHEC archive upload,
importer GraphQL mutations, monitor, target count lookups, checkpoint writes,
recovery classification and settlement. Octokit clients use the production
retry and throttling plugins. One in-process router serves `gitlab.com`,
`api.github.com` and `uploads.github.com`, and fails on any other origin.

The suite substitutes:

- Poll delays for the export and import.
- GitLab client retries, set to 0. In production, GET requests retry by default.
- Archive directory and size limit.
- Target credential resolution, which returns a fixed token.
- The migration-log fetch.
- Recovery scope validation.

It also uses one GraphQL throttle group per call.

## Official sources consulted

- [GitLab project import and export API](https://docs.gitlab.com/api/project_import_export/).
  Its export calls:
  - `POST /projects/:id/export` answers `202` with `{"message": "202 Accepted"}`.
  - `GET /projects/:id/export` reports `export_status` as `none`, `queued`,
    `started`, `finished` or `regeneration_in_progress`. It includes `_links`
    only when the export has finished.
  - `GET /projects/:id/export/download` downloads the archive.
- [GitHub Enterprise Importer migration support](https://docs.github.com/en/migrations/using-github-enterprise-importer/understanding-github-enterprise-importer/migration-support-for-github-enterprise-importer)
  lists GitLab, either GitLab.com or maintained self-hosted versions, as a
  source for GitHub Enterprise Cloud.
- [GitHub GraphQL migrations reference](https://docs.github.com/en/graphql/reference/migrations):
  - `MigrationSourceType` includes `GITLAB`.
  - `StartRepositoryMigrationInput` defines `gitArchiveUrl`,
    `metadataArchiveUrl`, `accessToken`, `githubPat`, `continueOnError`,
    `skipReleases`, `targetRepoVisibility` and `lockSource`.
  - `MigrationState` includes `IN_PROGRESS`, `SUCCEEDED`, `FAILED` and
    `FAILED_VALIDATION`.
- [Uploading migration archives to GitHub-owned blob storage](https://docs.github.com/en/enterprise-cloud@latest/migrations/using-github-enterprise-importer/migrating-between-github-products/migrating-repositories-from-github-enterprise-server-to-github-enterprise-cloud#uploading-your-migration-archives-to-github-owned-blob-storage).
  It documents a multipart upload under
  `uploads.github.com/organizations/{organization_id}/gei/archive/blobs/uploads`,
  in parts of up to 100 MB. The upload returns a `uri` of the form
  `gei://archive/{guid}`.

## Assumptions in the synthetic fixtures

1. **Direct download.** GitLab.com returns the export download as a `200`
   response with `application/gzip` content. The GitLab page does not say
   whether hosted downloads redirect to object storage. If they do, the client
   fails the run instead of following the redirect. The hosted source suite
   covers that failure.
2. **Export states.** The export advances from `queued` to `started` to
   `finished`. The client also treats `failed` as a terminal failure, but the
   consulted page does not list a `failed` status.
3. **Retention after restart.** The export stays downloadable while a
   recovered run resumes from `source_export` or `source_export_ready`. Recovery polls
   the existing export and downloads it again. An interrupted `archive_upload`
   requires review. The consulted page states no retention period.
4. **Single-request upload.** For archives of 100 MiB or less, the toolkit
   sends a single `POST /organizations/{id}/gei/archive?name=…` request and
   reads `uri` from the response. The consulted page documents only the
   multipart flow. The synthetic response follows the documented `gei://archive/{guid}`
   URI shape. The multipart path and ambiguous upload responses are covered by
   [`upload.test.ts`](../../../src/lib/server/migrate/github/upload.test.ts),
   not here.
5. **No GitLab credential at import.** The toolkit registers a `GITLAB`
   migration source and passes the export as `gitArchiveUrl` with no
   `metadataArchiveUrl`. It sends a placeholder `accessToken`, never the
   GitLab.com token. Two points are unverified: whether GHEC accepts this, and
   whether it imports metadata from the single GitLab archive.
6. **Unknown outcomes.** A `502` on export creation or on
   `startRepositoryMigration` means the write's outcome is unknown, not that
   it failed. An ID consisting only of blank characters is not a usable
   acknowledgement.
7. **Target state.** The target repository becomes visible after the first
   status read. The target counts are what the fixture archive holds: 2
   commits, 2 branches, 1 tag, 1 issue, 1 merge request and 0 releases. Count
   reads use the GitHub GraphQL schema and the REST `Link` pagination header.

## Evidence gaps

- The repository has no recorded GitLab.com export, GitHub-owned storage
  upload or GHEC import exchange.
- No live GitLab.com or GHEC account was used.
- Neither archive acceptance by GHEC nor migrated-data fidelity is verified.
- The following GitLab.com behavior is unconfirmed: export rate limits and
  download limits, token scope and role requirements, size limits, and export
  retention.
- GitLab.com to GHES uses a separate `gitlab-ghes` executor with its own
  contract. This suite only asserts that it is registered apart from this route.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file tests/providers/gitlab/hosted-to-ghec.contract.test.ts
```
