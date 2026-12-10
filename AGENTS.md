# Repository development

This is the GitHub Migration Toolkit: a Bun/SvelteKit dashboard and a separate
repository-analysis worker sharing SQLite. Preserve migration correctness,
durable history, and access scope when changing behavior.

## What the app is for

The app does three things, and only these until the human widens the scope:

1. **Profile**: inventory a source so operators know its size and contents.
2. **Map**: record who each source user and team is on the destination
   (mannequin reclaims for GHEC, Mappings for GHES).
3. **Migrate**: an operator starts a repository or batch and it works, or it
   stops before importing and says which mappings are missing.

Judge every change by whether it serves one of these for a real operator with
real data. The simplest code that does that is the goal; safety rules below
exist to protect remote writes, credentials and access, not to cover every
input a provider could theoretically send.

## Start here

- Read `CONTRIBUTING.md` and the relevant section of `docs/development.md`.
- Use `docs/code-map.md` to find the files that own dispatch, recovery, routes,
  providers and config before searching.
- Use `package.json`, `scripts/gates.ts`, production contracts, and nearby tests
  for current commands and behavior. Design documents can describe future work.
  They describe what operators see and do, not implementation detail such as
  character tables or byte-level parsing rules. An executor file or environment
  setting alone does not establish support.
- Use Bun at the version in `package.json` (currently 1.4.5). Server code depends
  on `bun:sqlite`; do not substitute Node, npm, or a different test runner.
- For direct tests in a fresh checkout, first run `bunx --bun svelte-kit sync`
  to generate aliases/types.
- Keep changes within the requested behavior. Change payloads and durable schemas
  only when the task needs it.

## Code quality

- Keep changes proportionate. Build the smallest change that does what the
  issue asks; prefer deleting or reusing code over adding it. Do not add
  handling for inputs a real provider or operator would not produce unless it
  prevents credential exposure, unauthorized access or an unsafe remote write.
- State the net production line change (added minus deleted, excluding tests)
  in every PR body.
- Before building, estimate the production lines. Ask the human before
  building a feature or fix expected to add more than about 300 production
  lines, and split any issue expected to change more than about 1,000. Exclude
  tests from both estimates.
- Give each function one responsibility and a name that describes its result or effect.
  Aim for at most 60 lines and 15 branches. Explain in a nearby comment when a
  longer sequence needs to stay together. Comments should record the reason for
  a decision, especially around access scope, retries and uncertain writes.
- Read settings through typed sections in `server/core/config/`. Server routes
  import server values through application or core. Put provider-specific rules
  in the provider implementations or their shared adapter registry.
- Validate SQLite rows at the read boundary before using them as domain data.
  Avoid asserting the return type of `.get()` or `.all()`.
- Run `bun run verify function-limits config-reads boundaries provider-rules deadcode`.
  The function limits scan all production TypeScript and Svelte scripts in `src`
  (not tests, generated files or the styleguide). The only exceptions are the
  temporary ones listed in `scripts/checks/function-limits.ts`.

## Development policy

There are no releases. Do not write legacy, alias, migration, or compatibility
code for settings, schemas, stored data, events, checkpoints, or messages.
Change the current schema directly and bump that domain's DomainStore version,
so an older data directory is refused with the fresh-directory message. A
schema change requires a fresh data directory.

## Contracts that matter

- Determine supported routes from `src/lib/source-provider.ts`,
  `src/lib/migration-target.ts`, application capabilities, and executor registry.
  Routes are per source edition: GitHub.com, GHE.com and GitHub Enterprise Server,
  GitLab.com and GitLab Self-Managed, Bitbucket Cloud and Bitbucket Data Center
  target GHEC; GitLab and Bitbucket editions also target GHES.
  `docs/route-matrix.md` records each route's support level.
- A timeout, abort, or lost response does not prove a remote write failed.
  Preserve checkpoints and `reconciliation_required` when the outcome is unknown.
  A saved GHEC import ID resumes monitoring, not submission. Keep approved
  nonsecret request options and admitted source/target identity on restart.
- Keep batches and restarts on the shared queue. Preserve run-token ownership,
  settling capacity, transactional claims, and GHES serialization.
- Credentials come only from configured settings. Never put
  tokens, private keys, signed URLs, or raw provider error objects in persisted
  request options, user-visible failures, events, page data, fixtures, or logs.
- Use request locals for authenticated identity. Enforce exact source-to-target
  grants and job ownership server-side; view access does not imply migration
  permission. Revalidate current authorization at dispatch and recovery.
- Preserve exact, lower-bound, and unavailable observations. Missing provider
  data must not silently become a measured zero.
- Prefer real in-memory SQLite tests.

## Task-specific guidance

Read only the skill relevant to the work:

| Work | Skill file |
|---|---|
| Backend policy, migrations, providers, persistence, auth, analysis worker | [.agents/skills/github-migration-development/SKILL.md](.agents/skills/github-migration-development/SKILL.md) |
| Product workflow, visual composition, Svelte implementation and responsive behavior | [.agents/skills/svelte-frontend-engineering/SKILL.md](.agents/skills/svelte-frontend-engineering/SKILL.md) |
| Styleguide, live specimens, fonts and text hierarchy | [.agents/skills/design-system-reference/SKILL.md](.agents/skills/design-system-reference/SKILL.md) |

If Svelte MCP is unavailable, use project checks and browser tooling and report the limitation. Follow [Migration Workbench](docs/design-system/migration-workbench.md), use approved client-safe DTOs, and test the affected interaction at desktop and 390px with long names, keyboard use and relevant empty/error states.

A UI change must name its design reference: a `docs/design/*.md` file on
`design/mappings-panel-mockups`, read with
`git show origin/design/mappings-panel-mockups:<path>`. If a UI issue has no
design reference, stop before editing and ask for one. Builders follow the
reference; the reviewer checks the result against it.

## Verification and generated files

- Attach UI screenshots to the PR description or comments; never commit them
  to the repository. The only committed design images live on draft reference
  PRs that are never merged.
- If GitHub image upload needs a sign-in the agent does not have, do not stop.
  Save the captures locally, say in the PR body where they are and what they
  show, and continue to review and merge. The operator attaches them if needed.
- If screenshots are captured locally, apply the `needs: screenshots` label so the operator can attach them.
- During development, run the nearest behavior tests and relevant gates, e.g.
  `bun run verify boundaries` after changing server imports.
- Use existing dependency-injection test hooks for external I/O/time. Restore
  overrides and environment changes. Keep provider tests deterministic and offline.
- Do not lower coverage thresholds, weaken architecture checks, or skip tests
  to make a change pass. The coverage gate enforces 90% lines and functions.
- Change production contracts/table metadata, then run `bun run docs:sync` and
  `bun run docs:check` for support-matrix, lifecycle, GHES phase, or durable-table
  changes. Do not hand-edit `BEGIN GENERATED` blocks in `docs/architecture.md`.
- Generate `src/lib/icons.generated.ts` with
  `bun scripts/packaging/generate-icons.ts`; do not hand-edit it.
- UI changes also need the affected configured Playwright workflow and visual
  inspection. Full `verify` includes E2E; production container smoke tests and
  image scans run separately in `.github/workflows/verify.yml`.
- Do not point seed, reset, recovery, or destructive scripts at an existing
  operator data directory for development verification. Use isolated fixtures.

Report the behavior changed, meaningful verification actually run, and any
remaining limitation. Development authorization does not itself authorize a live
migration, identity invitation, deployment, or production data reset.

## Roles

Orca runs this repository with one coordinator, builders and reviewers. This
file applies to everyone. Builders follow this file and load the applicable
task skill. The coordinator session
starts with the `coordinator` skill (`/coordinator` in Claude Code,
`$coordinator` in Codex). Review workers start with the `reviewer` skill.
Builders load neither.

## Working as a builder

- Work in your own worktree, started from up-to-date main. Commit only on your
  own branch; the coordinator handles merges.
- Push your branch and open a draft PR with the exact Beads issue title.
- Read your issue with `BEADS_DIR=<main checkout>/.beads bd show <id>`. Outside
  the main checkout, run every `bd` command with that `BEADS_DIR`.
- Never push main, rebase main, or run `bd dolt push`. Only the coordinator
  claims, closes, comments on dispatch and merge, and syncs issues.
- If the scope grows to include a sensitive path, stop and report it so the
  coordinator can reroute the work.
- Describe your route-matrix change in the PR body and do not edit
  `docs/route-matrix.md`.

### Sensitive paths

- `src/lib/server/migrate/**`, `src/lib/server/core/auth/**`
- `src/lib/server/core/github.ts`, `src/lib/server/core/credential-scope.ts`,
  `src/lib/server/core/db.ts`, `**/database/schema.ts`
- `src/hooks.server.ts`, `src/routes/login/**`, `src/routes/account/**`
- `src/lib/server/schemas.ts`, `src/lib/server/core/auth.ts`,
  `src/lib/server/core/ghes-target.ts`, `src/lib/server/core/targets.ts`,
  `src/lib/server/application/self-service/**`

## Parallel Orca workers

Claude Code project read rules reduce accidental access to local secrets. Keep
credentials out of agent-visible command output and artifacts. Shell and subprocess
filesystem isolation depends on the runtime sandbox.

- The repository setup in `orca.yaml` installs frozen dependencies and runs
  SvelteKit sync. If setup was skipped or Orca uses a different setup script, run
  `bun install --frozen-lockfile` when dependencies are missing and
  `bunx --bun svelte-kit sync` when generated types are missing. Use your assigned
  `E2E_PORT` for Playwright.
- Before submitting, run the shared local/CI gate manifest with `bun run verify`.
  A change is docs-only when every changed file is `*.md` or under `docs/`; for
  those, run `bun run verify docs format`.

## Commits, PRs, and Beads issues

- Use Conventional Commits for commit subjects, PR titles, and Beads issue
  titles. Use the types in `cliff.toml`. Put issue IDs only in the
  `Refs: <issue-id>` footers of commit messages and PR bodies, one per issue.
  Keep issue IDs out of source, scripts, tests, comments, and agent guidance.
- Do not include `Co-authored-by`, `Generated with`, or other tool-attribution
  trailers in commits or PR bodies. Record builder and reviewer details as
  factual metadata in the PR body, not as authorship credit or trailers.
- For breaking changes, add `!` before the colon in the subject or title and
  include a `BREAKING CHANGE:` footer. Keep that footer as the last paragraph
  of the squash commit.

## Fixing review findings

- For a P0–P1, before fixing, search for the same pattern in sibling code paths (other providers,
  other routes, other transports, UI and storage layers that carry the same data).
  Fix sibling occurrences of a blocking finding in the same PR, or file each as
  its own issue at the same priority; never leave them only as PR notes.
- For behavior findings, start with a test that fails on main and make it pass.
- In the PR description, list the sibling paths you checked.

## Beads

Issues live in Beads (bd), backed by a local Dolt server; run bd prime when
context is missing. Use bd for all task tracking; no markdown TODO lists or ad
hoc memory files.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:1105d646 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->
