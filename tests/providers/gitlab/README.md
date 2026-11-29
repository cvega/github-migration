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
