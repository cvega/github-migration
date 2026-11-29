# Bitbucket Data Center migration evidence

`native-ghec.test.ts` is **synthetic offline coverage**, not a sanitized recording
or evidence of a completed provider migration. It runs the production native
executor, Bitbucket HTTP client, SFTP staging/host-verification logic, GHEC
GraphQL helpers, target monitor/count parsing and in-memory SQLite checkpoints.
HTTP responses and the SFTP client are hand-authored substitutes. Archive upload
is substituted and checks byte-for-byte equality and archive identity. No external
service, source fixture stack or live workflow is invoked.

The cases cover acknowledged export checkpointing before polling, shared-home
export selection, binary byte preservation, truncated-transfer rejection and
cleanup, approved import options and renamed target identity, synthetic target
counts, unavailable counts, lost source/import acknowledgements, invalid import
IDs, startup classification and monitoring-only resume of a saved import ID.
The direct executor harness does not exercise admission, authorization, the
shared queue or terminal-state settlement; their existing suites remain the
evidence for those boundaries.

## Recording and fidelity gaps

No sanitized recorded Bitbucket native-export/SFTP/GHEC import session is
checked in. These synthetic examples must not be relabeled as recordings. The
archive is deliberately opaque synthetic bytes, not a purported Bitbucket native
archive. Matching bytes and synthetic count responses prove transport and DTO
contracts only, not GHEC importer compatibility or migrated-data fidelity.

Required future evidence is an explicitly authorized disposable Data Center
native export with its product version and sanitized export status responses,
the corresponding archive and shared-home SFTP transcript, and sanitized GHEC
upload/start/poll responses tied to that archive. A completed target comparison
must independently check commit object IDs, branch and tag tips, pull-request
states and content, review/comment history, authorship/mannequins and attachment
contents, recording intentional importer losses separately. Counts alone cannot
establish that fidelity. Captures must exclude credentials, private keys, signed
URLs and raw sensitive error bodies; do not capture against live SaaS as part of
this suite or fabricate missing recordings.

Run offline with `bun test --no-env-file tests/providers/bitbucket`. Supported
routes, live provider harnesses and workflow configuration are unchanged.
