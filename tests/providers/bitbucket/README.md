# Bitbucket Data Center migration evidence

[`native-ghec.test.ts`](native-ghec.test.ts) is synthetic offline coverage, not
a recording. It runs the production native executor, Bitbucket client, SFTP
staging and host verification, GHEC GraphQL helpers, monitor and SQLite
checkpoints against hand-authored HTTP and SFTP substitutes. It covers the
native export handoff: checkpointing before polling, shared-home selection,
byte-for-byte archive upload, truncated-transfer cleanup, lost
acknowledgements and monitoring-only resume of a saved import ID. Admission,
authorization and the shared queue are covered by their own suites.

**Gap:** the archive is opaque synthetic bytes and no Data Center export, SFTP
or GHEC import session is recorded, so GHEC acceptance and migrated-data
fidelity are unverified. Run `bun test --no-env-file tests/providers/bitbucket`.
