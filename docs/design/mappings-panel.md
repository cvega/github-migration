# Mappings: add a mapping by name

Reference only. This file and its mockups live on an unmerged PR branch for
builders and reviewers to read; they are never merged.

Operators map a source user or group to a GitHub user or team by name. They
never type a URL or a project key. The dashboard builds each identity from the
configured source, so typed, profiled and exporter-reported identities match.

Build to the mockups below. Ask before adding fields, states or options they
don't show.

## What stays

The saved-mappings list keeps its current layout: two columns (source,
GitHub), monospace names, grey second lines, pencil and trash buttons. Its
source line now names the source, for example `GitLab · gitlab-pilot.test`,
instead of a URL or host.

## The panel

**Add user mapping** and **Add team mapping** open one panel above the list,
laid out From → To.

- **From:** a chip to pick one of the configured sources, then the source
  username or group. As the operator types, the name is looked up in the
  profile and a card confirms it (name, how many repositories it's active in).
  A name the profile hasn't seen can still be saved.
- **Decision**, on the connector between the two sides:
  - GHES users: `Map to` or `Keep separate`.
  - GHES teams: `Merge into` only.
  - GHEC: `Reclaim as` only.
- **To:** the GHES username or team, or the GHEC organization member. It is
  checked against the destination and a card confirms it exists (or is a
  member, for GHEC).
- **Footer:** one plain sentence on what saving does, then Cancel and Save
  mapping. For teams, the amber line `Members of this team get access to the
  imported repositories.` takes its place.

| Case | Difference | Mockup |
|---|---|---|
| GHES user | Applies to the whole GHES instance. No organization field | [main.png](mockups/mappings/main.png) |
| GHES team | GHES organization picker on the To side. A Bitbucket Data Center group mapping applies to that group in every project migrated into the organization | [teams.png](mockups/mappings/teams.png) |
| Bitbucket Cloud source | Cloud has no usernames. The From field searches profiled people by display name and nickname; pasting an Atlassian account ID is the fallback | [cloud.png](mockups/mappings/cloud.png) |
| GHEC destination | Reclaims a mannequin after import. The To side is an organization member. Saved rows show the reclaim status: `Mapped · invitation goes out after import`, `Invitation sent · waiting for them to accept`, or `Claimed their history` in green. No Teams tab | [ghec.png](mockups/mappings/ghec.png) |
| Phone width | The panel stacks: From, decision, To, footer | [phone.png](mockups/mappings/phone.png) |

## CSV

| Kind | Columns |
|---|---|
| Users | `source`, `source_username`, `ghes_username`, `decision` |
| Teams | `source`, `source_group`, `organization`, `ghes_team` |

`source` is the source's name as shown in the source chip. Rows with an empty
target are skipped and stay undecided.

## Panel layout, revision 2 (current)

This layout replaces the panel in `main.png`, `teams.png` and `phone.png`.
Those three still show the From/To idea and the saved list; build the panel
itself to `panel-users.png`, `panel-teams.png` and `panel-phone.png`.

- One bordered panel: header (title, one-line scope, close), body, footer.
  No cards or borders inside the body.
- Decision first: a full-width two-option segmented control with equal halves,
  `Map to an existing user` / `Keep as a separate user` (`Map to existing` /
  `Keep separate` at phone width). Only the selected half is filled. Teams have
  no control; an info line says a source group can only be merged into an
  existing GHES team. GHEC uses the same single-line pattern for Reclaim as.
- Two mirrored columns on one grid with shared rows, a plain arrow between the
  input rows:
  - `Source` / `Destination` (teams: `Organization`): 36px fields of the same
    shape. Icon (16px, no box), name, then host in muted text, truncated with
    an ellipsis on one line. Source and organization are pickers; the GHES
    destination is read-only.
  - `Username` / `Existing GHES username` (`New GHES username` for Keep
    separate; teams: `Group` / `Existing team`): 36px inputs. Focus is an
    outer ring, never a thicker border.
  - One quiet line under each input for the lookup result (see the states
    below), not a card.
- Footer: one sentence on what saving does on the left (amber access warning
  for teams), Cancel and Save mapping on the right.
- Phone: one column in the order decision, Source, Username, lookup line, a
  down arrow, Destination, GHES username, lookup line; full-width 44px buttons.
- Icons: the mockups use stand-in glyphs. Use the app's existing GitLab,
  Bitbucket and GitHub marks from `Octicon.svelte` at 16px in that position.

Lookup lines:

| Situation | Line |
|---|---|
| Looking up | grey `Checking…` |
| Found in the profile | small avatar, name, `active in {n} repositories` |
| Not in the profile | grey `Not in the profile yet. You can still save it.` Save enabled |
| GHES user or team exists | green check, `{name} exists on GHES` |
| Missing for Map to / Merge into | red `No GHES user named {x}` (or team). Save disabled |
| Keep separate, login free | green `Will be imported as a new suspended user` |
| Keep separate, login taken | red field and `{x} already exists on GHES`. Save disabled |
| GHES unreachable | grey `Couldn't check GHES right now.` Save enabled |

![Revision 2, user mapping: map and keep-separate states](mockups/mappings/panel-users.png)

![Revision 2, team mapping](mockups/mappings/panel-teams.png)

![Revision 2, phone](mockups/mappings/panel-phone.png)

## Home page: profile, map, migrate

![Home page, needs mapping (top) and all mapped (bottom)](mockups/mappings/home.png)

Three cards in the current home card style, in order:

1. **Profile** (`/profile`): "Inventory a source: repositories, size, activity,
   and the people who worked in them." Footer: "{n} sources · {n} people".
2. **Map people** (`/mannequins`): "Match source users and teams to GitHub
   before you migrate, so imports never stop to ask." A progress bar with
   "{mapped} of {people} people mapped" and, when some are missing, an amber
   "{n} to map", an amber card border and an "Export people to map" link that
   downloads the draft CSV. When none are missing: green "Done" and
   "{n} teams mapped". Counts are totals across GHES destinations, using the same
   rule as Export people to map (profiled people with no saved mapping). With
   no GHES destination configured, the line reads "{n} ready to invite" from the
   GHEC reclaim statuses instead of the bar.
3. **Migrate** (`/migrate`): "Run one repository or a batch, with live progress
   and crash-safe recovery." When people are unmapped: amber "{n} people aren't
   mapped. Runs into GHES stop before import until they are." When all are
   mapped: green "Everyone profiled is mapped." and the link reads "Start a
   migration". Footer shows "{n} active" or "Ready".

Title "Profile, map, and migrate"; subtitle "Inventory your sources, match the
people in them to GitHub, then move repositories with nothing left to decide."
Operators without Mappings access see the Map card's counts but no export link.

## Mockups

![GHES user mapping, GitLab source](mockups/mappings/main.png)

![GHES team mapping, Bitbucket Data Center source](mockups/mappings/teams.png)

![Bitbucket Cloud person search](mockups/mappings/cloud.png)

![GHEC mannequin reclaim](mockups/mappings/ghec.png)

![Phone width](mockups/mappings/phone.png)
