# Migration lifecycle and durable state

Trace the affected executor, manager and `migrate/runs/` startup and direct-resume paths using the [code map](../../../../docs/code-map.md).

| Durable evidence | Recovery action |
|---|---|
| Confirmed GHEC import ID | Resume monitoring the same import. |
| Native export checkpoint before target start | Resume only with an admitted plan, valid server credential scope and a supported recovery predicate. GitLab's acknowledgement may lack a provider-issued export job ID. |
| Target start uncertain without an ID | Preserve `reconciliation_required` even with an older export checkpoint. |
| Source export write uncertain | Reconcile before repeating the export. |
| Lost request credentials | Keep secrets out of durable state. |
| Saved GHES GUID in audit/unlock | Finalize the same GUID. A GUID without a trustworthy phase requires reconciliation. |
| Unsupported or paused route | Preserve its classification. |

Keep batches and restarts on the shared queue. Preserve transactional claims, GHES serialization and run-token ownership. Cancellation awaits confirmation. Keep capacity occupied until the execution promise settles. Ignore late events from superseded attempts.

Restart with admitted source/target identity and approved nonsecret options. Preserve explicit reconciliation confirmation. Persist acknowledgements at remote-write boundaries. Retain foreign keys and historical rows. From 1.0 on, preserve upgrade ordering, legacy missing-plan visibility and history across idempotent upgrades. Follow the [pre-1.0 policy](../../../../AGENTS.md#pre-10-policy) until then.

Keep historical completion counts separate from later target observations. Preserve durable SQLite event sequences, bounded replay, validated cursors and buffered replay/live handoff. Terminal state must survive a missed final frame. Keep scoped sanitized operator JSON/NDJSON separate from raw administrator streaming.

Test remote call counts, checkpoints and durable state for uncertain writes, confirmed IDs, cancellation during settlement, restart while stopping, invalidated scope and late events. Exercise executor, queue, recovery, database and affected routes, plus the restart browser workflow for UI changes.
