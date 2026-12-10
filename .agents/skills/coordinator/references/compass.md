# Compass worker loop

For Compass dispatches, check installed and enabled agents with `orcacompass agents --json`, use a covering route's `launchArgs`, and use `--no-downgrade` when the task requires the requested capability.

For each Compass worker:

1. Start the worker with the route's exact `launchArgs`; do not edit them.
2. Run `orcacompass verify --dispatch <dispatch-id> --reservation <reservation.id> --json` once, without `--wait` (default and cap 60s).
3. On `started` or `reported`, continue. On `unknown`, report it once and keep supervising without retrying. On `rejected`, `stalled` or `failed`, follow the returned next steps.
4. When the worker finishes or is stopped, run `orcacompass release --dispatch <dispatch-id>`.
5. Record the agent and model reported by `orca orchestration worker-show` in the PR body.
