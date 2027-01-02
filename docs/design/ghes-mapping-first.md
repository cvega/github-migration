# Mapping first for GHES migrations

Design reference for deciding every person and team before a migration to GitHub Enterprise Server, for Bitbucket Data Center and GitLab alike. Reference only; this PR is never merged. It replaces GitLab's mid-import mapping. Teams come over, the exporters are unchanged, and archives are never edited.

## Why

Verification found GitLab imports creating teams under their source names, with repository access nobody approved, because GitLab decided only what ghe-migrator reported as conflicts. Bitbucket already decides up front. Both providers now follow one rule: decide first, then migrate, and give ghe-migrator an explicit decision for every person and team in the archive.

## Profile

- GitLab profiles count users from project and group membership and keep the existing repository metrics and readiness checks. They do not enumerate historical commits, issues, merge requests or comments to find mapping candidates.
- Bitbucket Data Center profiles continue collecting people and teams from source APIs.

## GitLab dry-run archive

- Dry run creates a temporary export per planned import, reads the people and teams from it, and discards the export after saving mapping evidence for that exact selection. Include identities that appear only in historical activity. Show the selected repositories and destination while the user reviews and saves decisions.
- Operators can open the existing assigned review when the entire selection has complete evidence and no teams. An operator approval requires a currently active GitLab account and an existing destination account, both checked again at launch. Resume review from the saved dry-run evidence after saving decisions. Enable launch once every observed identity has a decision. Revalidate the selection, destination and access before launch.
- Migration produces a fresh archive and applies the saved decisions. Before upload, pause for any uncovered identities introduced since dry run. Keep decisions users already saved.

## Mappings: decide before migrating

- Opened from readiness ("Review suggestions") or the Mappings page, scoped to the batch's projects and target.
- Heading: "<n> people and <k> teams need a decision", with the source projects, the target and the date of the evidence.
- Suggestions, grouped:
  - "Matched to an existing GHES account": the same login on GHES (case-insensitive). "Map to @<login>", with the reason ("Same login: <login>"). Matching by email is not automatic: GHES offers no verified-email lookup the app can rely on, and a wrong match is permanent. Administrators can still map anyone by hand.
  - "Left the company": inactive at the source (Bitbucket DC user `active` false, including deleted users; GitLab user state blocked or deactivated). A person whose active state the profile can't read is treated as unknown, not as having left. Handled by the target's "People who left" setting (below): either "Map to @<login> (suspended)" when their own suspended account exists, or "Needs a suspended account on GHES"; or "Map to ghost".
  - "Needs your choice": active at the source, or active state unknown, with no GHES account of the same login. Never decided automatically, never sent to ghost by the setting.
  - "Teams": "Merge into <org>/<team>" when a team with that name exists in the target organization; otherwise "Create <org>/<team>", with its members and repository access as exported.
- Each row has "Change". One button approves every suggestion: "Approve <n> suggestions"; rows that need a choice are left out and named beside it.
- Decisions are saved once and reused by every later import to the same GHES instance.
- Note on the page, "Mapping is permanent": "Pull requests, reviews and comments can't be moved to another account after migration. Commits keep their original author. The app never creates accounts: every person maps to one that already exists on GHES."
- The app never creates GHES accounts and never sends rename or map_or_rename for people. Every person is mapped with plain map to an existing account, active or suspended, or to ghost.

### Standalone suggestion picker

Place a collapsed **Review suggestions** disclosure directly below the saved
Users/Teams and Source controls. Its height does not grow with the number of
profile reports. When expanded, show the current GHES destination (host and
organization), a labelled **Find a project or source** search, and a single
choice of project. Each option identifies the namespace and source host.
Match search against both fields and keep the results in a bounded scrolling
area so the saved mappings remain nearby. Keep the selected project visible as
scope beside the **Review project suggestions** action. Until a project is
selected, disable the action. Show **No projects match your search** for an
empty search result. On narrow screens stack these controls and wrap long paths.

```text
Mappings
Match source users and teams to GitHub identities across repositories.

[ Users 18 ] [ Teams 5 ]                       Source [ All sources ▾ ]

▾ Review suggestions
Destination  ghes.example.com / migration-lab
Find a project or source
[ payments                                                                ]
┌─────────────────────────────────────────────────────────────────────────┐
│ (•) payments / core                         gitlab.example.com         │
│ ( ) payments / billing                      gitlab.example.com         │
│ ( ) payments                                bitbucket.example.com      │
└─────────────────────────────────────────────────────────────────────────┘
payments / core · gitlab.example.com             [ Review project suggestions ]

Saved user mappings
```

The picker preserves the selected project report, source provider and origin,
and current destination in the existing review URL. An existing scoped link
from Profile or dry run opens its review directly with its original context.
Those links do not require the picker.

## People who left: a setting per GHES target

- Setup, on each GHES target, under Repository visibility: "People who left", "Inactive in Bitbucket or GitLab, with no matching account on this GHES target". Two choices, no default:
  - "Map to their own suspended account": "Their name stays on their pull requests, reviews and comments, and the account can be handed back if they return. You create the suspended accounts on GHES; readiness lists who still needs one." Their own account is the GHES account with the same login.
  - "Map to ghost": "Their pull requests, reviews and comments show as a deleted user. Nothing to set up. This is permanent: they can't be moved to another account later. Commits keep their original author."
- Not chosen: "Not chosen yet. Migrations that include people who left stop at readiness until it is." Changing it later affects only migrations that haven't started.
- Per-person overrides in Mappings win over the setting (for example, map one person who left to a real account).
- Both behaviors were verified on GHES 3.22.5: a suspended account mapped with plain map stays suspended after import and unlock; plain map to ghost is accepted and credits ghost.

### Readiness for people who left

- Setting not chosen: "<n> people in this batch left the company", "Choose how <host> maps people who left. It's chosen once for this target.", with "Choose in Setup" and a disabled "Start migration".
- Own suspended account, some missing: "<k> people who left need a suspended account on GHES", "<m> already have one. Create the rest on <host>, suspended, then check again. The list has each person's name, source username and email, and the GHES login to create (the same as the source username)." Actions "Download list (CSV)", "Check again", disabled "Start migration". CSV columns: source, source username, name, email, GHES login to create (the source username, so it matches by login).
- Ghost: "<n> people who left will be mapped to ghost", "This target's setting. Override anyone in Mappings before launching; after migration it can't be changed." Nothing blocks.

![People who left: a setting per GHES target](mockups/mapping-first/people-who-left.png)

## Assigned person approvals

On Readiness, **Review mappings** opens the people for the selected repositories
and destination. Show the verified same-login suggestion when available. Under
**Change**, the operator may look up an existing GHES login by exact name and
approve that account. Show **Approve for this migration** and return to
Readiness with the same repository selection and refreshed mapping status.

An approval applies only to the signed-in operator's exact selection, including
the current View and migrate assignments, source connection, repositories,
completed profile runs, destination profile and organization. Another operator
or selection requires its own review. If an assignment or profile changes,
show **Review mappings again** and recheck the selection before launch. A saved
administrator mapping takes precedence.

Automatic suggestions match by login only. The administrator's People who left
setting determines ghost or own suspended account. Show that decision as
read-only and send missing suspended accounts or policy changes to an
administrator. Team create and merge decisions also require an administrator
because they grant repository access. Operators can see the blockers for their
selected repositories. Delegated person approval requires complete evidence
that every selected repository has zero teams. If teams appear in the export
or prepared records, an administrator must approve before mapping proceeds.

After launch, use the admitted person decisions for that import, including
restart and recovery. An archive identity outside the approved evidence still
needs review. GitLab dry-run results open the review for the saved mapping evidence.
Pre-upload archive review also uses its saved export as the selection.

On an owned import paused before upload, **Review mappings** opens the people
still unresolved in the retained export. Show the repositories and destination
in the review. An operator with current View and migrate grants for every
repository can look up an existing GHES account and **Approve for this
migration** when complete archive evidence shows zero teams and the person is
eligible under the destination policy. Administrator mappings take precedence.
Unknown policy eligibility, missing suspended accounts, and exports with teams
require an administrator.

Approvals apply only to this owner, destination, exact import membership and
archive checkpoint. A changed grant, membership or archive requires another
review. When the final blocker clears, return to the import card and enable
**Continue import**. The operator continues explicitly from the retained export,
which is checked again before upload. Closing review keeps the import paused.
Review never modifies a reusable mapping. A hold after upload or prepare keeps
its existing continuation rules.

## Readiness

- Blocks launch until everyone in the batch is decided: "<n> people and <k> teams in this batch need a decision", "<m> have a suggestion ready. Launch opens once everyone is decided.", with "Review suggestions" and a disabled "Start migration".
- When everything is decided, today's "All people and teams are mapped" line shows.

## Safety check before upload

- After export, the app checks that every person and team in the archive has a decision. Normally it passes unnoticed.
- If not (someone commented after the profile ran, or the migration credential sees more than the profile's), the import stops before upload in Needs review, keeps the export, and names them: "<count> people in this export have no decision: <names>. Nothing was uploaded and the export is kept. Decide on them, then continue." Actions: "Review <count> people" and "Continue import" (enabled once decided; continues from the kept export without exporting again).
- At import, the mapping sent to ghe-migrator holds a decision for every person and team in the archive, not only reported conflicts. Nothing takes ghe-migrator's defaults.

![Mappings: decide before migrating](mockups/mapping-first/mapping-suggestions.png)

![Readiness and the safety check](mockups/mapping-first/mapping-check.png)
