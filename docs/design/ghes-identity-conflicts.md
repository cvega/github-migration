# GHES identity and team conflicts

Map users and teams up front in Mappings, then migrate. If GHES reports a user
or team that already exists there and nobody mapped it, the run stops before
importing anything, names it, and continues from mapping once it is decided.

The names come from `ghe-migrator conflicts` after `prepare`, the same for
every provider; they are not predicted before export. User decisions apply
across the GHES instance. Team decisions apply within the target organization.

## Decisions in Mappings

| Choice | Field | Line beneath |
|---|---|---|
| Map to (user) | `Existing GHES username` | `Their history is attributed to this account.` |
| Keep separate (user) | `New login`, suggested as `<name>-<source>` | `Imported as a new suspended user.` |
| Merge into (team) | `Existing team slug` | `Members of this team get access to the imported repositories.` |

- `Add user mapping` or `Add team mapping` opens the mapping panel. It checks
  the source name against the profile and the GHES login or team on the
  destination as you type. A Bitbucket Cloud person is picked from the
  profiled workspace or entered as an Atlassian account ID.
- A pending row shows `Needs a decision` and a `Decide {source}` editor. A
  user starts with neither `Map to` nor `Keep separate` selected. A team can
  only be merged, so its editor shows the slug field at once.
- Rows show the source name with its source, such as
  `GitLab · gitlab.example`, and the decision in words: `Mapped to the
  existing user`, `Kept separate as a new suspended user` or `Merged into the
  existing team`.
- A source login that GitHub reserves shows `Reserved login on GitHub` and can
  only be mapped or kept separate. A reserved login cannot be the kept-separate
  login: `root is reserved on GitHub. Choose another login to keep separate.`
- Saving never replaces a different saved decision. An edit applies only if
  the row still holds the decision the editor showed.
- Pending rows are listed for the selected destination (`target` and `org` in
  the address). Other destinations with pending names are linked above the
  list as `{GHES host}/{organization} ({count})` or `{GHES host} ({count})`.

### Mappings CSV

`Export CSV` downloads the approved rows for one organization and source
identity type. For GHES the file also lists names still waiting for a decision
with an empty target; fill them in and import the file.

| Identity type | Header |
|---|---|
| GHES user | `source,source_username,ghes_username,decision` |
| GHES team | `source,source_group,organization,ghes_team` |
| Mannequin login or node ID | `source_identity,target_username` |

`source` is the configured source label. `decision` is `map` (or empty) or
`keep_separate`. In a GHES file a blank target leaves the row undecided; in a
mannequin file a blank target rejects the import. Import accepts up to
5000 rows and 2560 KiB; a malformed file or a duplicate source among the
filled rows rejects the whole file.

## When a decision is missing at import

The run ends **Failed**, not **Review required**:

- Status: `Failed: {n} decisions needed`, then `Nothing was imported. The
  prepared archive is kept on GHES.`
- One alert, `{n} names already exist on GHES`, with a line per name:
  `jsmith already exists on {GHES host}.`, `{team} already exists in {org}.`
  or `admin is reserved on {GHES host}.` It ends with `Decide each one in
  Mappings, then restart from mapping.`
- Actions: `Open in Mappings` (this migration's target and organization) and
  `Restart from mapping`.
- Each conflicting user and team is recorded as pending in Mappings.
- `Restart from mapping` keeps the GUID and mapping checkpoint and re-reads
  conflicts for the prepared archive; it does not export, transfer or prepare
  again.

Before each mapping pass, approved user decisions are checked on GHES: a mapped
login must exist and a kept-separate login must not. Only a 404 proves a login
is free; any other lookup failure stops the run before `map`. A kept-separate
login that already exists, including one an earlier import created, stops the
run the same way; edit the decision to `Map to` that login and restart.

Keep separate is sent to `ghe-migrator` as `rename`; a team is always sent as
`merge`. A GitLab project this run archived for export stays archived through
the stop and the restart, and is unarchived once that import finishes or fails
for another reason. Other mapping stops, such as a conflict that remains after
an approved mapping, still end in **Review required**.
