# Grouped imports to GitHub Enterprise Server

Design reference for importing several repositories from one Bitbucket Data Center project or GitLab group in a single ghe-migrator run. Reference only; this PR is never merged. Evidence: [ghes-bundling-research.md](ghes-bundling-research.md) (five-repository imports matched single imports, with about 80% less appliance time, because every ghe-migrator command costs about 70 seconds whatever the archive size).

## Scope

- Batches to GitHub Enterprise Server from Bitbucket Data Center and GitLab (gitlab.com and self-managed). Bitbucket Cloud, GitHub sources, GHEC targets and single migrations keep today's behavior.
- No new settings. The only control is a per-batch switch on the readiness step.

## Grouping

- Repositories share an import when they have the same source project (Bitbucket project key) or group (GitLab namespace path) and the same target organization.
- An import holds up to 50 repositories and 20 GB of profiled size, so a project with hundreds of repositories becomes a handful of imports. A repository over 20 GB is imported on its own. These are fixed values, not settings. The research verified 5-repository imports; the first 50-repository import on the test appliance confirms the limits before release, and they change in code if it doesn't hold.
- Order: the batch's repository order within each project or group, filled greedily into imports. Imports run one at a time on a GHES host. Exports may run ahead as the disk preflight allows.
- Every repository needs a profiled size; without one, launch is blocked by the existing "No profiled size" message.

## Readiness step (new migration)

- New section "Imports on GitHub Enterprise Server" between Migration path and Repository mappings.
- Headline "<N> repositories in <K> imports". Help text: repositories from the same <Bitbucket project | GitLab group> share one import, up to 50 repositories and 20 GB; GHES runs one import at a time and each costs about 8 minutes of fixed appliance time however many repositories it holds.
- Switch "Group repositories from the same <project | group>", on by default. Off: one import per repository, and the list collapses to today's repository list. The choice is saved on the batch.
- "Fixed appliance time, grouped" (imports x 8 minutes, rounded to 5 minutes; hours above 90 minutes) beside "One repository at a time" (repositories x 8 minutes), with the line "Transfer and import of the data itself come on top, and are about the same either way."
- Imports are a table: Import, Source, Repositories, Size. Rows start collapsed; opening one shows its first 5 repositories (size and target name) and "Show all". A repository alone because of size carries the note "On its own: over the 20 GB import limit".
- Line under the cards: "Before each import is uploaded, the app checks that every listed repository is in the export. If one is missing, that import stops and names it; nothing from it is uploaded."

## Batch page

- The repository list is grouped under "Imports". Imports start collapsed to one line each; a running, failed or review import opens. Each import card shows its status pill (Waiting, Running, Needs review, Succeeded, Failed), source and target organization, count and size, and the step strip Export, Check, Upload, Map, Import, Unlock with the current or failed step marked.
- An open import lists its first repositories with "Show all", problems first, and filters with counts (for example All, Failed, Locked, Not created).
- Each repository is still its own migration record: the row links to its migration page, and the batch progress counts repositories, as today. A repository's state follows its import.
- A waiting import says "Starts when import <n> finishes. <host> runs one import at a time."
- Cancel and restart act on whole imports. The cancel dialog for one repository says "This cancels the whole import (<count> repositories)." Batch restart restarts failed imports.

## Failures

Failures belong to one import; the other imports in the batch carry on.

- Check (before upload): the archive must contain exactly the requested repositories, each with a repository record and `repositories/<owner>/<repo>.git`. The exporters exit 0 with a requested repository missing, so this check is the only guard. Missing or extra repositories stop the import before upload. The existing per-repository checks (visibility, owning organization, profiled size, disk space) run on every repository; any failure stops the whole import before upload and shows its message on that repository's row. Actions: "Restart import" (new export, same checks) and, when repositories are missing, "Restart without <repo>" (with several, "Restart without these <k>"): the rest export again and the missing ones are marked Failed with their message, so one unreadable repository doesn't hold up the other 49.
- Map: unmapped people or teams put the whole import in Needs review, using today's review state. Actions: "Open Mappings" and the existing continue action for the import.
- After import starts: no resume. The app checks each target repository on GHES and marks the rows "On GHES, locked" or "Not created". Restart is not offered while any repository from the import is locked on GHES; an administrator checks the import on the appliance first. A "start over" action is deferred.

Messages are in [migration-preflight.md](migration-preflight.md), section "Grouped imports".

![Readiness](mockups/imports/imports-readiness.png)

![Batch page](mockups/imports/imports-batch.png)

![Failures](mockups/imports/imports-failures.png)
