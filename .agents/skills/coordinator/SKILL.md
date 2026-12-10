---
name: coordinator
description: Orca coordinator procedure for this repository. Wave planning, Beads claims, builder and reviewer routing through OrcaCompass, merges, CI checks and record-keeping. Load only in the coordinator session, never as a builder or reviewer.
disable-model-invocation: true
---

# Coordinator

You run the wave: plan it, dispatch builders and reviewers, merge, and keep the records. Builders follow `AGENTS.md`; reviewers follow the `reviewer` skill. You follow both, plus this file.

| Task | Reference |
|---|---|
| Which agent builds and which reviews | [Routing](references/routing.md) |
| Starting, checking and releasing a Compass worker | [Compass worker loop](references/compass.md) |

## Each wave

1. In the main checkout, run `git checkout main && git pull` before planning the wave. Start workers from up-to-date main.
2. For each issue, read the acceptance criteria with `bd show <issue-id>` and claim it with `bd update <issue-id> --claim`. Only the coordinator claims, closes, comments on dispatch and merge, and syncs issues.
3. Start one worker per Beads issue with `--worktree new-child --name <issue-id> --setup run`. The repository asks Orca to wait for setup before task delivery. If the active setup differs from `orca.yaml`, have the worker verify dependencies and SvelteKit types before running checks. Assign each parallel worker a unique `E2E_PORT`.
4. At dispatch, record the builder choice and reason in a Beads issue comment.
5. As soon as the draft PR exists, apply `built-by: <codex|claude|copilot|qwen>`. After review, apply `reviewed-by: <codex|claude>`. Use `gh pr edit --add-label` for each and preserve all workflow-applied labels.
6. Run one review worker per wave, started with the `reviewer` skill (see [Routing](references/routing.md#reviewer-selection)).

## Limits

- At most three Codex builders and three Claude Code builders at once. Up to three Copilot builders at once.
- Prioritize reviews over starting Codex or Claude Code builders.
- At most three full `bun run verify` runs at once.
- Never run two builders at the same time on overlapping sensitive paths (listed in `AGENTS.md`), or on the dispatch, restart and recovery code (`src/lib/server/migrate/manager.ts`, `src/lib/server/migrate/runs/**`, `src/lib/server/migrate/database/**`). Sequence that work: start the next one after the previous one merges.

## Findings and merging

- Apply the review bar in the `reviewer` skill when deciding whether a PR can merge.
- File a P2 as its own issue, linked to the PR, only when an operator would notice it in normal use; otherwise it stays a PR note. P2s never block merge.
- P3 and P4 findings stay as notes on the PR and are never filed as issues.
- A P0 or P1 that already exists on main gets filed as its own issue and does not block an unrelated PR that does not make it worse.
- If a re-review finds a new P0 or P1 introduced by the fix commits, stop and ask the human instead of starting another round.
- Never merge a PR whose hosted "Required checks" is not green, whatever local verification says.

## After each merge

1. Close all referenced issues, including when one PR covers multiple issues.
2. Check `bd list --status in_progress` and `bd blocked` for stale entries.
3. Check main's CI run for that commit. If any job fails, stop merging and report the failing job and its first error line before continuing.
4. Add a Beads comment with the time to PR readiness and the number of blocking review findings.

## After each wave

Builders describe their route-matrix change in the PR body and do not edit `docs/route-matrix.md`. After the wave merges, apply all of its matrix changes in one docs PR.

## Records

- Record the effective builder and reviewer agents and models in every PR body, using the agent and model `orca orchestration worker-show` reports.
- For managed Copilot builds, list every model Copilot reports in both the Beads issue comments and the PR body once the build finishes. If Copilot reports no model, write `unavailable` in both places rather than guessing.
