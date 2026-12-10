# GHES imports, identity decisions and grouped imports

Exporter-based routes to GitHub Enterprise Server (Bitbucket Data Center, Bitbucket Cloud, GitLab) share one import pipeline. Most GHES fixes land here; read this before changing it.

| Concern | Owner |
|---|---|
| Phases, checkpoints, settlement | `src/lib/server/migrate/ghes/import.ts`, phase list in `ghes/job.ts` |
| ghe-migrator commands over SSH | `ghes/ssh.ts` |
| Conflict and mapping CSVs, mapping audits | `ghes/mapping.ts` |
| Grouped plan, pre-upload check | `ghes/import-plan.ts`, `ghes/grouped-check.ts`, `ghes/grouped-archive.ts`, `ghes/archive-identities.ts` |
| Durable state | `database/import-jobs.ts`, `database/grouped-imports.ts`, `database/identity-mappings.ts` |

## Phases and what a checkpoint proves

Each phase writes its checkpoint before the remote step it names, so a saved phase says what may have happened on the appliance.

| Phase | Meaning | On interruption |
|---|---|---|
| `pending`, `exporting` | Source export running in the exporter | Recovery resumes the same exporter |
| `archive_ready`, `archive_review` | Local archive and hash saved; nothing uploaded | Recheck the archive; it may be uploaded later |
| `transferring` | SCP to the appliance started | Needs review: a partial archive may exist |
| `preparing` | `ghe-migrator prepare` started; GUID saved once it returns | No GUID yet: needs review. With a GUID: resume mapping |
| `mapping`, `mapping_review` | Mapping passes on the prepared GUID; `mapping_review` is a shared import paused for decisions | Recovery: needs review (uncertain write). An explicit restart re-reads conflicts for the same GUID |
| `importing` | `ghe-migrator import` started | Needs review. Never submit another import for the GUID |
| `auditing`, `unlocking` | Import acknowledged; finalizing | Single import: continue finalization on the same GUID, except when the import requires an identity audit (approved teams were bound). Recovery lacks the original team bindings, so the repository stays locked for an administrator. Shared imports never resume |

A known pre-import stop (missing decisions, malformed or non-UTF-8 ghe-migrator output, a mapping that GHES did not confirm, two teams created at one slug) is a proven outcome: every earlier call completed and nothing was imported. It keeps the GUID, the mapping checkpoint and any source lock so an explicit restart re-reads the same prepared archive without exporting, transferring or preparing again.

## Identity decisions

- Names come from `ghe-migrator conflicts` after `prepare` and from the archive's mapping records, the same for every provider. They are not predicted before export.
- A user maps only to an existing GHES account. A team either merges into an existing team or is created at a new slug. Decisions are saved in Mappings per GHES instance (users) or per organization (teams).
- Before each mapping pass, approved decisions are checked on GHES: a mapped login must exist and a team to create must not. Two archived teams that would create the same slug stop the run.
- A reported name with no approved decision is recorded as pending in Mappings, and the run stops before import with the names (at most 200 kept, every one counted).
- Mapping passes repeat while GHES reveals new conflicts: at most 3 for a single import, 1 for a shared import. A repeated mapping or unchanged conflicts stop the run.
- After mapping, the GUID's mapping records must confirm every applied mapping before import starts.
- ghe-migrator rows are used exactly. The source URL is the mapping key, so a row that would need trimming or byte replacement stops the run instead of being cleaned.

## After import

The import audit must report no failed records. Before unlock, the imported repository's owner and name are confirmed through the GHES API, and approved team destinations through the mapping records when teams were bound. Anything unconfirmed leaves the repository locked and needs an administrator.

## Grouped imports

- Batches from Bitbucket Data Center or GitLab to GHES can share one ghe-migrator run: up to 50 repositories and 20 GB of profiled size per import, one project's repositories kept together where they fit. Imports run one at a time per appliance.
- Shared exports never lock or archive source repositories.
- Before upload, the local archive must contain exactly the requested repositories, and every archived user and team must have an approved decision. Otherwise the import pauses for review or fails that member; nothing is uploaded.
- After a shared import starts there is no resume: an interruption needs an administrator, and the repositories stay locked.
- Cancel and restart act on the whole import.

## Tests

`ghes/*.test.ts` (phases, mapping rows, grouped archive, identity decisions, SSH), `tests/providers/gitlab/ghes-migration.test.ts`, `tests/providers/bitbucket/cloud/ghes.test.ts`, and the `ghes-decisions`, `ghes-mapping-decisions` and `grouped-imports` browser suites.

Code and these tests are the source of truth. `docs/design/ghes-identity-conflicts.md` still describes a "Keep separate" decision for users that the code no longer offers.
