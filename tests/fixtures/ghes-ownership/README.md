# GHES archive ownership fixtures (research, read-only)

Small, sanitized copies of the records ghe-migrator reads to decide who owns an
imported repository. Hosts are `*.example`, bot logins are renamed, emails and
member lists are dropped, and only the fields below are kept. No credentials.

| File | Provenance | Owning organization record |
|---|---|---|
| `gitlab-group.json` | Real export, gl-exporter 1.7.17, project in a top-level group | yes |
| `gitlab-subgroup.json` | Real export, gl-exporter 1.7.17, project in a nested group | yes |
| `bitbucket-project.json` | Real export, bbs-exporter 1.13.0, repository in a normal project | yes |
| `gitlab-user-namespace.json` | **Serializer-derived**, not exported | no |
| `bitbucket-personal.json` | **Serializer-derived, live export unverified** | no |

Real exports ran the configured local exporter images read-only against the dev
sources with `--lock-projects=false` and stopped at local archive inspection. No
appliance was contacted and no source was locked or written. The dev sources had
no user-namespace or `~user` repository, and this task was read-only, so the two
personal fixtures are built from the exporter source, not from an archive.

## Fields that prove ownership

Every archive carries `organizations_*.json`, `repositories_*.json`,
`users_*.json` and `teams_*.json` (schema 1.2.0).

- `repositories[].owner` is the URL of the owning record.
- `organizations[].url` is the URL of an organization record.
- A repository is organization-owned only when `repository.owner` equals the
  `url` of an organization record in the same archive.
- Compare URLs, never `login`. For nested GitLab groups `organization.login` is
  the last path segment (`prof01`) while `url` and `repository.owner` use the
  dash-joined full path (`groups/migrate-prof01`).
- Team records carry `organization`, which should equal the same URL.
- A user-owned repository has `owner` equal to a **user** URL, and the archive
  has zero organization and zero team records.

## Exporter source evidence

GitLab (gl-exporter 1.7.17, `project_exporter.rb`): `export_owner_of_project`
calls `get_owner_and_kind(namespace path)`, which tries `Gitlab.user_by_username`
first and the group lookup second, then runs `export_user` or `export_group`.
Only `export_group` serializes an `organization`, its members and the team
records. A project in a user namespace therefore produces one repository
record whose `owner` is the user URL, plus user records, and no organization.
This matches the Phase 2 report (personally owned source: one user and one
repository record, no organization record; the import landed in the mapped
user's personal namespace). Cross-check against the real group fixtures: the
group archive has `repository.owner == organization.url` and team records, the
user-namespace shape has neither.

Bitbucket Server (bbs-exporter 1.13.0, `repository_exporter.rb`): when
`project_model.user_project?` (project key starts with `~`) the exporter
serializes only `project["owner"]` as a user and skips `export_project`, which
is the only place that serializes the `organization` and adds the project's
teams. `repository.owner` is still the project's `links.self` URL, and
`git_url` is `repositories/<key>/<slug>.git`, so a personal repository carries
`~USER` in the path. **Not verified live:** the exact `owner` URL a running
server returns for a personal project (assumed `https://host/users/<slug>`).

## Dashboard behavior today (why a new check is needed)

- `bitbucketArchiveRecords` (`src/lib/server/migrate/ghes/archive-records.ts`)
  already throws "Expected one Bitbucket organization in mapping manifests", but
  `readMappingRecords` (`ghes/import.ts`) catches that error, announces "Using
  GHES mapping audit" and falls back to the appliance, after upload and prepare.
  The check does not stop a personal archive.
- GitLab has no local archive reader (`localMappingRecords` is unset).
- `buildGhesMigrationMap` (`ghes/mapping.ts`) forces any `organization` record
  to `targetOrg` and the repository to `targetOrg/targetRepo`. With no
  organization record that mapping cannot move the repository out of a personal
  namespace, which the Phase 2 run confirmed.
- Nothing reads the destination owner after import.

## Proposed checks

Pre-upload (new, in the archive-ready branch of `importFromCheckpoint`, before
`connectAppliance`; both providers):

1. Read only the root `organizations_*.json` and `repositories_*.json` members
   with the existing streaming reader, with its size limits.
2. Require exactly one organization record and exactly the admitted repository
   count. Refuse if `repository.owner` differs from that organization's `url`.
3. Refuse otherwise with `<repo> belongs to a personal namespace; GHES imports need an organization-owned source.`
   Name the repository only, never URLs that could carry credentials.
4. Map only that organization to `targetOrg`. Refuse an archive whose repository
   names do not equal the admitted set.

Post-import, before unlock reports success (new, after `auditImport`):

5. Read each intended `targetOrg/<name>` with the site-administrator client and
   require 200 with `owner.login` equal to `targetOrg` (case-insensitive) and
   the expected visibility.
6. On 404 or a different owner, settle as `reconciliation_required`, keep the
   GUID and do not delete anything. A repository in a personal namespace is
   uncertain remote state that needs an operator.

## Item 4 plan (rtlk), under 300 production lines

1. Add `ghes/archive-ownership.ts`: a shared reader returning
   `{organizations, repositories}` URLs, and `assertOrganizationOwned`. Reuse the
   `archive-records.ts` tar streaming and size limits; move the shared parser
   there instead of duplicating it. About 70 lines.
2. Add `verifyArchiveOwnership?(archivePath, signal)` to
   `ExporterGhesSourceAdapter`, set for GitLab and Bitbucket (Server and Cloud),
   called before `connectAppliance`. A refusal fails the job before any remote
   write, so it stays a plain failure. About 30 lines.
3. Add `verifyImportedOwner` after `auditImport` using the existing
   `createSingleClient` pattern in `targetLookups`. About 50 lines.
4. Tests using these five fixtures: both group shapes pass, both personal shapes
   refuse with the exact message, an archive with a second organization or a
   repository owned by a different URL refuses, a 404 or wrong-owner readback
   settles `reconciliation_required`. Wrap the fixtures into small tarballs in
   the test; no change to production code paths for the fixtures.

Open items that block merging rtlk: confirm live the owner URL of a Bitbucket
Server personal project; decide whether GitLab and Bitbucket Cloud share the
reader (Cloud uses the same `bitbucketArchiveRecords` today); a design
reference is required before editing.
