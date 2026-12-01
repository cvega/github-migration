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

## Mockups

![GHES user mapping, GitLab source](mockups/mappings/main.png)

![GHES team mapping, Bitbucket Data Center source](mockups/mappings/teams.png)

![Bitbucket Cloud person search](mockups/mappings/cloud.png)

![GHEC mannequin reclaim](mockups/mappings/ghec.png)

![Phone width](mockups/mappings/phone.png)
