# Routing builders and reviewers

Compass routes only `claude` and `codex`. The coordinator explicitly selects `copilot` and `qwen-code`.

Route sensitive-path builds and reviews with `--tier frontier --no-downgrade`. The sensitive paths are listed in `AGENTS.md`.

## Builder, in this order

1. Route P0–P1 work and work touching any sensitive path to Codex or Claude Code through OrcaCompass. Stop and reroute here if the scope grows to include a sensitive path. Wait for Compass capacity when needed. Copilot and Qwen are ineligible for this work.
2. Work is on the critical path if it blocks other ready work or the user is waiting for it. Route critical-path work to Codex or Claude Code through OrcaCompass. If Compass shows Codex or Claude Code near its usage limit, use Copilot for non-sensitive P2–P4 critical-path work.
3. Route remaining work to Codex or Claude Code through OrcaCompass too. Use Copilot only as overflow: for non-sensitive P2–P4 work that is ready while every Codex and Claude Code builder slot is busy, or while Compass shows both near their usage limits. Copilot never replaces an available Codex or Claude Code builder. GitHub managed policy may set its model. Record the models Copilot reports and select a reviewer according to the reviewer selection rules. Pass `--model` only if the installed Orca supports overriding the selected agent's model.
4. Use Qwen only when the user asks, for one bounded, non-sensitive P3 task in an isolated worktree with no credentials.

## Reviewer selection

Claude Code builds go to Codex, and Codex builds go to Claude Code. For Copilot builds whose reported models are all from one family, use the other family (Codex or Claude Code) as reviewer. If the models are mixed-family or unreported, use Codex or Claude Code, whichever has more headroom per OrcaCompass.

A Copilot build reporting only a third family (such as Gemini or MAI) may use either Codex or Claude Code: both are outside the builder's family. Either may also review a future non-Copilot builder from a third family if it is approved for use. For Qwen-built work, either may review, with Claude Code preferred.

For sensitive changes, use Claude Code or Codex directly with its strongest model at high effort. If an eligible reviewer is unavailable, wait or ask.

Start each review worker with a spec that names the `reviewer` skill, for example `Use the reviewer skill to review PR #<n>.`

## Fallback

Retry mechanical format, lint, and type failures with the same agent without counting them as stops. After two design-level failures, or if Copilot is unavailable, reroute to Codex through OrcaCompass, subject to the builder limits and review priority, and record why.
