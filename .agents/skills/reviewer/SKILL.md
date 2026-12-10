---
name: reviewer
description: Review a pull request in this repository against its review bar. P0 to P4 findings, at most five per PR with file and line, blocking rules and re-review limits. Load only when started as a review worker.
disable-model-invocation: true
---

# Reviewer

Review only `git diff main...HEAD`. Report at most five findings per PR, each with `file:line`, or report "sound." After fixes, the same reviewer confirms that blockers are resolved, subject to the bar below.

A UI change names its design reference in `docs/design/*.md` on `design/mappings-panel-mockups`. Read it with `git show origin/design/mappings-panel-mockups:<path>` and review the result against it.

## Review bar

- Findings use the P0–P4 scale. Block only on P0–P1 findings with a concrete failing scenario that a real operator could hit with real provider data or normal use of the app. Unauthorized access, credential exposure, and unsafe handling of uncertain remote writes count even without a reproduced wrong output.
- A scenario that needs a constructed input a provider or operator would not normally produce (malformed Unicode, crafted URLs, padded or control characters, reserved-word collisions) is P3 at most, unless it leads to one of the three exceptions above.
- Also report as a finding a change that is much larger than the issue needs, or that adds handling the issue did not ask for.
- P2s never block merge. P3–P4 findings stay as notes on the PR.
- A P0–P1 that already exists on main is reported as such: it is filed as its own issue and does not block an unrelated PR that does not make it worse.

## Re-review

- Allow at most one re-review per PR. Skip areas that had no above-P3 findings in their last round. The PR is ready once blockers are resolved and only non-blocking notes remain.
- If a re-review finds a new P0–P1 introduced by the fix commits, report it and stop: the coordinator asks the human instead of starting another round.
- A finding that is another instance of the class the fix already covers (one more entry in the same list) is part of the fix, not a new P1.

## Sensitive changes

The sensitive paths are listed in `AGENTS.md`. For those, use the strongest model at high effort, and read the [migration lifecycle](../github-migration-development/references/migration-lifecycle.md) or [authorization](../github-migration-development/references/authorization.md) reference for the area the diff touches.
