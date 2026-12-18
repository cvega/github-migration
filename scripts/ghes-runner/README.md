# Local GHES command runner

This standalone Bun process owns one configured GHES target. The dashboard is
not wired to it yet. Use two existing owner-only directories under trusted
parents. Keep the claim database on independent storage that cannot roll back
with the runner ledger. Access to the socket authorizes appliance commands,
so only the runner and trusted dashboard should run as this user.

```sh
bun scripts/ghes-runner/service.ts provision "$runner_dir" "$claim_dir"
bun scripts/ghes-runner/service.ts serve "$runner_dir" "$claim_dir"
```

Provision once and pin the printed pair UUID outside the runner stores.
Serving uses the normal GHES target configuration, including its SSH key and
host key pin. Never provision a replacement to clear an outstanding claim.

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

Only matching `never_started` and `finished` observations establish inactivity
for this invocation. A finished command can have rejected rows, a busy prepare
or a failed audit. Never advance a migration from a receipt or exit code alone.
Keep the hold on all other states, errors and binding mismatches. SSH loss,
runner death before journal commit or sustained journal contention can leave
the attempt held indefinitely.
