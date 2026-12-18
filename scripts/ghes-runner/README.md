# Local GHES command runner

This standalone Bun process owns one configured GHES target. The dashboard uses
it only when configured. Use two existing owner-only directories under trusted
parents, neither inside the other. Keep the claim database on independent
storage that cannot roll back with the runner ledger. Access to the socket
authorizes appliance commands, so only the runner and trusted dashboard should run as this user.

```sh
bun scripts/ghes-runner/service.ts provision "$runner_dir" "$claim_dir"
bun scripts/ghes-runner/service.ts serve "$runner_dir" "$claim_dir"
```

Provision once and pin the printed pair UUID outside the runner stores.
Serving uses the normal GHES target configuration, including its SSH key and
host key pin. Never provision a replacement to clear an outstanding claim.

If you tried the initial offline runner (`7ca5d89a`), its claims lack the
fingerprint required by this version. Settle every hold using the old stores
before provisioning a fresh runner ledger and claim store. Keep the old pair
for history. Never replace stores to clear a hold.

## Command contract

Use `bindOperation(target, pairId, ordinal, operation)` from `contract.ts`
once per command and persist the full binding before sending. POST JSON
over `runner.sock` in the runner directory. The caller owns authorization,
sequence numbers and matching the response binding to the current checkpoint.

- `{action: "submit", binding, operation}` may send one command. Use archive
  basenames for prepare and import. Map takes CSV over stdin. Audit counts
  failed records. Only the original connected call gets a typed `result`.
- `{action: "status", binding}` can publish a pending receipt without sending
  SSH commands. Use this after disconnect. Startup also publishes pending
  receipts. Neither path resumes queued work.
- `{action: "fence", binding}` prevents a delayed submission from starting
  if the attempt is missing or queued. It cannot stop a dispatched command.

Matching `never_started`, `finished` and `operator_confirmed_inactive`
observations establish inactivity for this invocation. A finished command
can have rejected rows, a busy prepare or a failed audit.
A connected nonzero exit with a clean channel close returns
`{kind: "failed", exitCode}` unless a more specific result or ambiguous output
applies. Later lookups omit the result. Never advance or retry a migration
from a receipt or exit code alone.
Keep the hold on all other states, errors and binding mismatches. SSH loss,
runner death before journal commit or sustained journal contention can leave
the attempt held indefinitely.

## Recover an unresolved hold offline

Stop the runner and prevent automatic restarts. A GHES administrator must
verify on the appliance that this exact invocation has ended and no work
from it remains active or pending. If uncertain, keep the hold. Obtain the
original full binding JSON from the saved dashboard checkpoint. Use the same
runner account, target configuration and pinned stores.

```sh
bun scripts/ghes-runner/service.ts recover "$runner_dir" "$claim_dir" --confirmed-inactive < binding.json
```

The command takes the daemon lock and checks the independent claim against
the binding. It records inactivity before freeing capacity. If interrupted,
check status after restarting the daemon. If still held, stop it and repeat
the verification and recovery. Never change the binding or delete stores.
After recovery the same binding returns `operator_confirmed_inactive` with
a null exit code, no pending receipt and no result. Reconcile appliance
changes separately. Recovery never sends a command or confirms success.

## Dashboard deployment

The dashboard migrate schema v41 requires a fresh data directory. Before
switching directories, stop new admissions, finish existing GHES activity
and reconcile every uncertain hold on the old instance. Keep its data
directory as history. Never use fresh dashboard or runner stores to clear
an appliance hold.

Use the same effective UID, target profile, SSH settings, staging directory
and site administrator in both processes. Only the runner needs access to the
independent claim store. Mount the owner-only socket directory at the dashboard
and set `GHES_RUNNER_SOCKET` to the absolute path of `runner.sock` and
`GHES_RUNNER_PAIR_ID` to the provisioned UUID. Protect every parent directory
from replacement. The socket and pinned pair are the trust boundary. Keep
other dashboard instances and unrelated appliance writers off this target.
Run the service under separate supervision so a dashboard restart leaves it alive.

With both settings absent the dashboard uses direct SSH. When enabled,
prepare, map, import, failed-record audit and unlock go through the runner.
Keep direct access for SCP, archive checks, conflicts, mapping and repository
audits, API calls and cleanup. A disconnected command never falls back to SSH.
The dashboard fences the exact attempt on recovery and retries unavailable
observations with backoff.

A matching terminal receipt frees capacity for independent batches. The
affected import stays in `reconciliation_required` with its saved phase and
any known GUID. Remaining queued work in the same serialized batch may stay
paused. Neither Continue nor restart can replay the import. An administrator
must reconcile the affected migration on GHES before creating replacement work.

Manual reconciliation is also required if the dashboard consumes a connected
result but crashes before advancing past `preparing`, `auditing` or `unlocking`.
Do not repeat the command. Check the repository lock state on GHES if unlock
may have started.

For offline recovery, first stop the dashboard and runner and independently
verify that the exact command is inactive on the appliance. An administrator
can read the binding in a private terminal from the dashboard data directory.
Match the migration ID, phase and GUID before using the binding with the
runner's offline confirmation command.

```sh
sqlite3 -readonly gh-migrate.db 'SELECT migration_id, phase, ghes_import_id, runner_binding FROM ghes_import_jobs WHERE runner_binding IS NOT NULL AND runner_release IS NULL;'
```

The last field contains the complete binding JSON, including the input digest.
It contains no CSV or credentials. Keep it administrator-only. If inactivity
cannot be established, leave the hold in place. Never edit either database to
clear a hold or provision another pair to bypass it.
