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
- GitLab.com-to-GHES stays paused; this suite does not exercise it beyond the
  admission rule in the policy tests.
