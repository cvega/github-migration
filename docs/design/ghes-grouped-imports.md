# Grouped imports to GitHub Enterprise Server

Design reference for choosing repositories by project and importing many of them in a single ghe-migrator run. Reference only; this PR is never merged. Evidence: [ghes-bundling-research.md](ghes-bundling-research.md) (five-repository imports matched single imports, with about 80% less appliance time, because every ghe-migrator command costs about 70 seconds whatever the archive size).

## Scope

- Release 1 (administrators): grouping, the readiness section, the batch page and failure handling below. Release 2: assigned users, the remaining project-picker work for them, and dry run, marked as such below.

- Operators are usually assigned one or more Bitbucket projects or GitLab groups. A batch may be a whole project, some repositories from one project, or repositories from several projects. All three are supported.
- Choosing repositories by project applies to every batch, any target. Grouped imports apply to batches to GitHub Enterprise Server from Bitbucket Data Center and GitLab (gitlab.com and self-managed). Bitbucket Cloud, GitHub sources, GHEC targets and single migrations keep today's import behavior.
- No new settings. The only control is a per-batch switch on the readiness step.

## Choosing repositories (batch, Repositories step)

- Keep the existing numbered wizard, progress rail, step content and Back/Continue dock. On Repositories, use a compact "Migration type" switch with "Single repository" and "Batch". The batch project picker opens by default when the source has profiles. For administrators, "Paste a list" is a secondary action in the same row. It opens the existing text box and file drop. Operators select from assigned projects.
- "Your projects" ("Your groups" for GitLab, subgroups by full path): the source projects the operator may migrate, with search. Each shows its repository count and size from its latest profile. A project that hasn't been profiled is listed but can't be picked: "Not profiled yet. Profile it to choose its repositories."
- Each project has a checkbox for all of it and opens to pick some repositories, for bulk migrations that aren't the whole project. Typing part of a name filters the list, and "Select <k> matching" / "Clear <k> matching" act on everything the filter matches, not only the rows shown. The project shows a partial state ("23 of 94 repositories").
- "Selected" panel: total repositories, project count and size, and one line per project ("All 120", "93 of 94"). Note: "Lists come from each project's latest profile (<date>). Repositories created since then aren't listed; profile again to include them."
- A whole-project pick is the list at launch, not a live rule.

## Grouping

- A batch has one target organization, so the whole batch is packed into imports, whatever projects or groups the repositories come from. Each project's repositories stay together where they fit; a large project spans several imports and small ones share one.
- An import holds up to 50 repositories and 20 GB of profiled size, so a project with hundreds of repositories becomes a handful of imports. A repository over 20 GB is imported on its own. These are fixed values, not settings. The research verified 5-repository imports; the first 50-repository import on the test appliance confirms the limits before release, and they change in code if it doesn't hold.
- Order: by project or group, then the batch's repository order, filled greedily into imports. Imports run one at a time on a GHES host. Exports may run ahead as the disk preflight allows.
- Every repository needs a profiled size; without one, launch is blocked by the existing "No profiled size" message.

## Readiness step (new migration)

- New section "Imports on GitHub Enterprise Server" between Migration path and Repository mappings.
- Headline "<N> repositories in <K> imports". Help text: the batch is packed into imports of up to 50 repositories and 20 GB, keeping each project's repositories together where they fit; GHES runs one import at a time and each costs about 8 minutes of fixed appliance time however many repositories it holds.
- Switch "Group repositories into shared imports", on by default. Off: one import per repository, and the list collapses to today's repository list. The choice is saved on the batch.
- Imports are a table: Import, From (the projects or groups in it), Repositories, Size. Rows start collapsed; opening one shows its first 5 repositories (size and target name) and "Show all". A repository alone because of size carries the note "On its own: over the 20 GB import limit".
- Line under the cards: "Before each import is uploaded, the app checks that every listed repository is in the export. If one is missing, that import stops and names it; nothing from it is uploaded."

## Batch page

- The batch header shows its status, repository count, start time, and a compact source-to-destination line. The progress summary sits immediately above **Imports**.
- When a batch has multiple imports and each is Waiting, Running, or Succeeded, use one workbench. The import selector sits on the left at desktop widths and above the selected import on narrow screens. Open the running import by default, or the first import when none is running. Keep the current selection while it is available.
- Keep separate import cards when a batch needs intervention so operators can see all blockers and actions without switching imports. Each import shows its status, projects and target organization, repository count, and size.
- Summarize the active or failed step, or the number of completed steps. **View checks** expands Export archive, Validate archive, Upload archive, Apply identity mappings, Import repositories, and Unlock repositories with their actual states.
- **Repositories** lists source and destination paths, size, and status. Show problems first, retain filters and **Show all**, and allow search within the selected import in the workbench.
- Each repository is still its own migration record: the row links to its migration page, and the batch progress counts repositories, as today. A repository's state follows its import.
- A waiting import says "Starts when import <n> finishes. <host> runs one import at a time."
- Cancel and restart act on whole imports. The cancel dialog for one repository says "This cancels the whole import (<count> repositories)." Batch restart restarts failed imports.

## Failures

Failures belong to one import; the other imports in the batch carry on.

- Check (before upload): the archive must contain exactly the requested repositories, each with a repository record and `repositories/<owner>/<repo>.git`. The exporters exit 0 with a requested repository missing, so this check is the only guard. Missing or extra repositories stop the import before upload. The existing per-repository checks (visibility, owning organization, profiled size, disk space) run on every repository; any failure stops the whole import before upload and shows its message on that repository's row. Actions: "Restart import" (new export, same checks) and, when repositories are missing, "Restart without <repo>" (with several, "Restart without these <k>"): the rest export again and the missing ones are marked Failed with their message, so one unreadable repository doesn't hold up the other 49.
- Map: unmapped people or teams put the whole import in Needs review, using today's review state. Actions: "Open Mappings" and the existing continue action for the import.
- After import starts: no resume and no per-repository inventory. The import shows "Needs an administrator" and stays locked; restart is not offered. An administrator checks the import on the appliance directly. A "start over" action is deferred.

## Dry run (release 2)

- Readiness has two actions: "Dry run" and "Start migration", with the line "A dry run checks source access, target names, visibility, and mappings. It does not export or start an import." Administrators and assigned users both have it.
- A dry run checks through the source and GHES APIs, with no export: the source credential can read each repository, no target name is already taken on GHES, visibility from the profile is allowed for the target, and everyone is mapped. It never exports, uploads, imports, locks or archives anything, uses no archive disk, and doesn't use the GHES appliance slot, so it can run while real imports are going.
- Results show on the batch page with a "Dry run" label: a summary ("141 of 144 repositories are ready", with what's wrong in one line), then the imports with problems first. Each repository row shows Ready or its problem; each import shows Ready, "<k> problems" or "People to map".
- Actions on the results: "Dry run again", "Migrate the <n> ready" (starts the real migration with only the ready repositories) and "Migrate all <n>" (enabled once nothing has a problem). Starting from a dry run runs the normal migration, including its export and archive check.
- On an assigned user’s dry-run result, **Review mappings** opens person review for the saved repository selection and destination. Eligibility follows [Assigned person approvals](ghes-mapping-first.md#assigned-person-approvals). After approval, refresh the result and show any remaining blockers. **Migrate all** can use the approval for that exact selection. **Migrate the ready repositories** requires its own review if the subset needs delegated decisions. A stale review shows **Review mappings again**.
- Under the summary: "A dry run doesn't export, so a problem that only shows while exporting or importing still shows in the real run, which checks the archive before upload."
- The existing "Keep source unlocked" option is unchanged: it is a real migration that leaves the source alone. It is not a dry run; rename its internal value so the code doesn't call it one.

![Dry run results](mockups/imports/imports-dry-run.png)

## Assigned users (release 2)

This is a self-service tool: assigned users run their own migrations, and administrators step in only when the appliance itself needs attention.

- Profile is the landing page for both roles. Administrators profile sources in advance and assign access. Both roles start a migration at Migrations → New migration and use the same numbered wizard and batch page. Remove the profile report's Build migration plan section after the operator launch path is available.
- Repositories step: "Your projects" lists only the projects assigned to them. Each project shows where the assignment sends it ("to engineering"). One migration goes to one organization: projects assigned to a different organization are shown with "Goes to a different organization: start a separate migration for it." and can't be added. View-only assignments show "View only: you can profile it but not migrate it."
- Administrators choose the source and destination on Path and review Source access. Operators open on Repositories, with the assigned path shown on the rail. They continue directly to Target, which shows the destination and organization from the selection. Visibility follows the target's allowed options.
- Readiness: the same import plan and grouping switch as administrators. **Review mappings** lets operators approve existing-account person matches for the current selection. Returning from review restores the selection and refreshes readiness. See [Assigned person approvals](ghes-mapping-first.md#assigned-person-approvals). Team decisions and target policy are administrator actions.
- Batch page, for batches they started: the same import cards and actions as administrators. They can restart an import, restart without missing repositories, cancel, and continue an import once everyone is mapped. For a pre-upload archive review, **Review mappings** lets operators resolve eligible people on the retained export. **Continue import** uses the same checkpoint once decisions are complete. See [Assigned person approvals](ghes-mapping-first.md#assigned-person-approvals). The administrator's target policy determines ghost or own suspended account. Operators cannot change that policy. A required suspended account that does not exist is an administrator action.
- Needs an administrator: only when repositories from an import are locked on the appliance (failed after import started) or the outcome on GHES is unknown. The card says "Needs an administrator", explains why, and says nothing is expected of the user. Their other imports carry on.
- The server allows each action only for the batch's owner, within their current assignments, as it does for single migrations today.

![Assigned user: choose from your projects](mockups/imports/imports-operator-select.png)

![Assigned user: their own batch](mockups/imports/imports-operator-batch.png)

Messages are in [migration-preflight.md](migration-preflight.md), section "Grouped imports".

![Choosing repositories](mockups/imports/imports-select.png)

![Readiness](mockups/imports/imports-readiness.png)

![Batch page](mockups/imports/imports-batch.png)

![Failures](mockups/imports/imports-failures.png)
