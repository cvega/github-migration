# GHES identity and team conflicts

How the dashboard asks for, records, and applies decisions about people and
teams whose names already exist on a GitHub Enterprise Server target. It covers
every route into GHES: Bitbucket Data Center, Bitbucket Cloud, GitLab
self-managed, and GitLab.com. Routes into GHEC are out of scope; they use
mannequins and reattribution after import.

This spec fixes the behavior, states, and wording. Visual treatment follows
[Migration Workbench](../design-system/migration-workbench.md); where the two
seem to disagree, the Workbench rules decide how it looks and this spec decides
what it says and does.

## Why decisions are required

`ghe-migrator` reports a conflict when an archive record collides with
something on GHES. Its defaults are unsafe for two record types:

- **User.** The default maps a source person to the GHES account with the same
  login. If they are different people, their history belongs to the wrong
  account, and GHES cannot reattribute it later.
- **Team.** The default merges the source group into the existing team. That is
  an access change: the team's members gain access to the imported repository,
  and the group's members join a team that may reach other repositories.

Organization and repository conflicts are resolved from the operator's route
choices and never ask.

## Principles

1. Never guess who a person is. Missing evidence means a person needs review,
   never an automatic map.
2. Every decision is recorded with who approved it, including group approvals.
3. Ask before export, not after. The mapping step stays as a backstop.
4. A stop names its cause. A missing decision is never shown as a remote-status
   review.
5. Scale by groups. Nobody approves a thousand rows one at a time.

## Decisions

| Record | Choice | Effect on GHES |
|---|---|---|
| User | **Map to** an existing login | The person's history is attributed to that account |
| User | **Keep separate** as a chosen login | Imported as a new suspended user; default login `<login>-<source>`, such as `jsmith-bitbucket` or `jsmith-gitlab` |
| Team | **Merge into** an existing team (merge-only for now) | The group's members and access join that team. Creating a separate team is deferred to Beads `gh-migrate-dashboard-mzw.7`, blocked by live test-appliance evidence in `gh-migrate-dashboard-mzw.6` |

A team can only be merged. GitHub's `ghe-migrator` documentation lists the
mapping actions for each record type
([Migrating data to GitHub Enterprise Server](https://docs.github.com/en/enterprise-server@latest/migrations/using-ghe-migrator/migrating-data-to-github-enterprise-server),
"Possible mappings for each record type"): `import` for all record types,
`map` for users and organizations, `rename` for users, organizations and
repositories, `map_or_rename` for users, and `merge` for teams. No documented
action creates a team that conflicts with an existing one under a different
slug, so the toolkit does not offer creating a team separately. Validation,
storage and the mapping CSV all refuse a separate team, and a team is never sent
as `rename`. Offering it again needs a documented, verified `ghe-migrator` path.

Reserved logins (`admin`, `root`, and the rest of GitHub's reserved names) can
only be mapped or kept separate. User decisions apply to the whole GHES
instance: a person has one account there, so a decision saved while importing
into one organization applies to every import into that instance, and a person
reported again from another organization is the same pending row. Team
decisions apply to one organization, because a merge grants access inside it;
the same group can be merged differently, or be pending, in each organization.
GHEC mannequin mappings stay per organization.

## Evidence groups

Each provider adapter reports, per source user, which of these it can provide
for its edition: email, active or deactivated, bot or service account. The
preflight compares that with GHES users (site-admin export) and groups each
conflict into exactly one group, in this order:

| Group | Rule | Proposed decision |
|---|---|---|
| Service and reserved accounts | Reserved login, or a bot or service account in the source | Keep separate |
| Deactivated in the source | The source reports the account deactivated or blocked | Keep separate |
| Same login and same email | Both sides report the same email | Map |
| Same directory | Both sides report an email, the emails differ, and the administrator turned this on for this GHES instance | Map |
| Needs review | Anything else, including any person with missing evidence | None: decide each |
| Teams in the organization | A source group's slug exists in the target organization | Merge |

A proposed decision applies only after an administrator approves the group.
One approval per group per GHES instance covers later batches; new members of
an approved group inherit its decision until someone overrides them. The team
group is approved per organization, because a merge grants access inside it.
The first approval stands and names the administrator who gave it. Needs review
proposes nothing, so it has no approval.

### What the preflight reads

The check runs when review opens for a GHES destination, with the server's own
credentials and only for repositories the same launch would be admitted for. It
writes nothing to the source or to GHES.

| Side | Read | Used for |
|---|---|---|
| GHES | The site-admin SSH utility `ghe-user-csv -o` | Every login and its email |
| GHES | `GET /orgs/{org}/teams` with the site administrator token | Team slugs of the target organization |
| GitLab self-managed, GitLab.com | `GET /projects/:id/members/all`, `GET /projects/:id`, and `GET /users/:id` for a member whose login exists on GHES | Members with their state; the project's group and the groups it is shared with; the bot flag and an email |
| Bitbucket Data Center | Repository and project `permissions/users` and `permissions/groups`, and pull-request authors, reviewers and participants | Users with email, active flag and account type; groups |
| Bitbucket Cloud | Pull-request authors, and `GET /2.0/users/{uuid}` for an author whose login exists on GHES | The users the Cloud archive holds, with account type and status |

A name is a conflict when its login is a GHES login (without letter case) or a
reserved login, or when a group's slug is a team in the organization. The slug
is the group name in lower case with each run of characters outside `a-z`,
`0-9` and `_` replaced by one hyphen; a GitLab group is named by the last part
of its path. The mapping key is the source URL the archive reports: GitLab's own
`web_url`, `{origin}/users/{slug}` and
`{origin}/admin/groups/view?name={group}#{PROJECT}` for Bitbucket Data Center,
and `https://bitbucket.org/{account UUID}` for Bitbucket Cloud.

Each edition declares which fields its API can report:

| Edition | Email | Active state | Bot or service |
|---|---|---|---|
| GitLab self-managed | When public or readable by the token | `state` | `bot` on the user record |
| GitLab.com | When public or readable by the token | `state` | `bot` on the user record |
| Bitbucket Data Center | `emailAddress` | `active` | `type` (`SERVICE` or `NORMAL`) |
| Bitbucket Cloud | Never | `account_status` | `type` (`app_user` or `user`) |

A field the source did not report for a person is missing evidence, whether the
edition never reports it or this account has none. Grouping is strict about it:

- A map is proposed only for an account the source reports as a person and as
  active, with an email reported by both the source and GHES. Without any of
  these the person needs review, with same directory on or off.
- An email with nothing to read in it is a missing email, from the source or
  from GHES. Something to read is a letter, digit, punctuation mark or symbol
  that is drawn. An empty value has none, nor does one of only whitespace,
  control or format characters, characters Unicode marks default-ignorable
  (variation selectors, joiners, the Hangul fillers), the few symbols defined
  as blank, a combining mark with no letter under it, or private-use and
  unassigned code points. Two such values are never the same email, and one
  beside a real address is never a differing email. Any other value is
  compared exactly as reported, invisible characters inside it included.
- Same login and same email needs the two emails to be equal; they compare
  without letter case. Same directory covers the people whose two emails
  differ. It is a statement about the instance, not evidence about one
  account, and its approval covers later batches, so it never stands in for a
  missing email.
- Bitbucket Cloud reports no email, so none of its people is ever in a group
  that maps.
- Keep separate is proposed only when a login can be suggested, could be saved,
  and is not already a GHES login. Otherwise the account needs review. A
  Bitbucket Cloud account is named by its UUID, so it never gets a suggestion.
- A state or account type the provider adds later is not reported, never
  assumed active or a person.

A listing that is cut short (20 pages of GitLab members or Cloud pull requests,
1,000 Bitbucket pull requests) or refused (a Bitbucket permission list needs
administrator access) leaves the result incomplete, and the section says so.
The import stop below remains the backstop for any name the check did not see.

### Same directory

`Same directory on {GHES host}: Off` is a statement on Mappings for the selected
GHES target, with `Turn on` and, once set, who set it. The line beneath reads
`Turn this on only when source accounts and {GHES host} accounts come from one
directory, so the same login is the same person. Review then proposes a map for
people whose emails differ, which still needs approval. A person with an email
missing on either side needs review.`

Every change of the statement withdraws the group's approval and returns its
pending members to review, so turning it on again proposes nothing until a
check groups names by the new statement and the group is approved afresh.
Saved decisions stay. Turning on a statement that is already on changes
nothing: it, who made it and its approval stand.

A check groups names by the statement in force at the moment it records them,
and the review remembers which statement that was. Approving the group from a
review whose statement has since been turned off, or turned off and on again,
is refused with `Same directory changed for {GHES host}. Check the names
again.`, whether or not the group has pending members; nothing is approved or
decided. `Check again` then lists the names as the statement in force groups
them. The other groups do not depend on the statement.

## Where it appears

### Review stage of a migration or batch

A **Name conflicts on GHES** section sits after repository mappings and before
source handling. It is absent when there are no conflicts, and for a GHEC
destination, which has no name check.

- Heading line: `{n} names already exist on {GHES host}` (`1 name already
  exists` for one), with the guidance `User decisions apply to this GHES
  instance. Team decisions apply to {org}.`
- One plain row per group: group name, count, proposed decision (`Keep
  separate`, `Map`, `Merge`, or `None: decide each`), and either a check with
  `Approved by {name}` or an `Approve` action. Opening a group lists its
  identities, each with its evidence and either `{proposal}: {login or slug}`
  with `Decide`, or its saved decision, `Approved by {name}` and `Override`.
  Override opens the same control with the saved decision selected, and applies
  only if the row still holds the decision it showed.
- The needs-review identities follow as rows: source identity, the evidence
  from both sides (`j.smith@corp.example` against `jsmith@contractor.example`,
  or `No email in Bitbucket Cloud`), and a two-option segmented control. No
  option is preselected for a person in this group; the field and `Save
  decision` appear once one is chosen. `Map to` offers the existing GHES login.
- Evidence lines say what the source reports: `Reserved login on GitHub`, `Bot
  or service account in {source}`, `Deactivated in Bitbucket` or `Blocked in
  GitLab`, and, for a missing field, `Account type not reported by {edition}`,
  `Active state not reported by {edition}` or `No email in {edition}`. A GHES
  account without an email reads `{email} against no email on {GHES host}`.
- `Export CSV`, `Import CSV` and `Check again` actions belong to the section
  header. Export downloads the instance's user decisions for this source;
  import opens Mappings in a new tab, so the review is kept; check again reads
  both sides once more.
- Team rows state the consequence in one line: `Members of this team get access
  to the imported repositories.`
- While the check runs the section's place reads `Checking names on {GHES
  host}`. If it cannot run, it reads `Could not check names on {GHES host}:
  {reason}` with `Check again`, and the launch is not blocked: the import still
  stops on any name without a decision, before anything is imported. An
  incomplete listing reads `A source listing was cut short, so some names may
  be missing. The import stops if one needs a decision.`

The action dock shows `Launch {n} repositories` when some repositories are
ready, with the status text `{m} wait for {k} undecided names` (`1 waits for 1
undecided name`). When nothing is ready, the launch action stays in place,
disabled, and the status text says what to decide: `Decide {k} names to
launch`. Repositories whose identities are all decided may launch. The rest
stay listed on review: after a partial launch the page stays there with
`Launched {n} repositories.` and `Open the batch`, and deciding the remaining
names launches them as a further batch. When every repository is ready the
launch keeps its usual wording. The stage title reads `Ready to launch`,
`Ready to launch {n} of {total}` or `Names need a decision`.

### Mappings

Decisions made in review are ordinary mappings. Mappings lists users per GHES
instance and teams per organization, with the decision, who approved it, and
the group it came from, as one line under the decision: `Approved by {name} ·
{group}`. A pending row shows its group under `Needs a decision`. A decision
saved before approvals were recorded names nobody. Team conflicts appear here
as pending, the same as users.

A pending row shows `Needs a decision` in place of the GitHub user or team and
a `Decide {source}` action. The editor, headed `Decide {source}`, has a
two-option segmented control with nothing selected for a user: `Map to` or
`Keep separate`. The field appears once an option is chosen. A team has no
choice to make: the editor shows the `Existing team slug` field at once, with
the amber merge line and `GHES can only merge this group into an existing
team.` beneath it.

| Choice | Field | Line beneath |
|---|---|---|
| Map to | `Existing GHES username` | `Their history is attributed to this account.` |
| Keep separate | `New login`, filled with `<login>-<source>` | `Imported as a new suspended user.` |
| Merge into (team) | `Existing team slug` | `Members of this team get access to the imported repositories.` in amber |

`Save decision` saves an approved decision. The suggestion is built only from
a recognized source login, reduced to
characters GitHub accepts and shortened so the suffix fits; an unrecognized
source suggests nothing. A Bitbucket Cloud person is named by account ID, so
it gets no suggestion. Editing a saved GHES user decision opens the same control
with its decision selected; editing a team opens its slug. Saving never replaces a different saved decision;
that is an edit, which applies only if the row still holds the decision the
editor showed. Mannequin mappings for GHEC stay single-target and cannot be
kept separate, and no team can be.

A decided row shows the login or slug and, beneath it, `Mapped to the existing
user`, `Kept separate as a new suspended user` or `Merged into the existing
team`. A user whose recognized source login is
reserved shows `Reserved login on GitHub` under the source, and its editor says
`{login} is reserved on GitHub, so it can only be mapped or kept separate.` A
kept-separate login cannot itself be reserved: saving `root` is refused with
`root is reserved on GitHub. Choose another login to keep separate.` Forms
post back to the same `target` and `org`, so a refusal keeps the destination's
pending rows listed. Sources are shown by
name only for known URL shapes: a Bitbucket user (`…/users/{slug}`) by its
username, a Bitbucket group (`…/admin/groups/view?name={group}#{project key}`)
as `{project key} / {group}`, such as `PROF01 / project_admin_access`, a GitLab
user (`/{username}` or `/users/{username}`) by username, and a GitLab group
(`/groups/{path}`) by its full path. The shape is checked against the key's
exact text, not the parsed URL, and each name is shown exactly as written:
nothing is trimmed, decoded or rebuilt. Every segment must be the expected one
or a name within its allowlist, which admits only characters a URL carries
unencoded and without meaning:

| Part | Characters | Length |
|---|---|---|
| Bitbucket user slug | letters, digits, `._~@-` | at most 127 (`ApplicationUser.MAX_SLUG_LENGTH`) |
| Bitbucket project key | a letter, then letters, digits, `_` or `-` (`Project.KEY_REGEXP`) | at most 128 (`Project.MAX_KEY_LENGTH`) |
| Bitbucket group name | letters, digits, `._~@-` | at most 255, the user-directory limit; Bitbucket documents no group characters |
| Bitbucket context path segment (never shown) | letters, digits, `._~-` | at most 255 |
| GitLab username | letters, digits, `_`, `-`, `.`; starting and ending with a letter or digit, no two of `_.-` in a row, not ending with `.git` or `.atom` | 2 to 255 |
| GitLab top-level group | the same | 1 to 255 (GitLab documents no group length; the username limit is used) |
| GitLab subgroup | the same | 1 to 255 each, at most 19 below the top-level group |

No name may be only dots. The URL's authority must itself be plain: an ASCII
host of letters, digits, `.` and `-` or a bracketed IPv6 literal, and an
optional numeric port. URL parsing decodes a percent escape in the host
(`%67itlab.invalid` is `gitlab.invalid`), maps full-width letters, strips tabs
and newlines and drops empty credentials, so a URL whose authority has any of
these is unrecognized, whatever its path, and shows the parsed host.

GitLab's reserved names apply by position, as its routing rules
(`Gitlab::PathRegex` at gitlabhq `d7b9a61`) enforce them. A username or
top-level group may not be a top-level route (`TOP_LEVEL_ROUTES`), such as
`users`, `groups`, `help`, `dashboard` or `o`, compared without letter case.
Only usernames may not start with `admin.`, `dashboard.`, `explore.`,
`groups.`, `health_check.`, `help.`, `projects.`, `public.` or `search.`, or
end with `.` and a key of Rails' `Mime::EXTENSION_LOOKUP`, such as `jon.png`:
the extensions Rails 7.2.4 registers (images, fonts, audio and video, `html`,
`json`, `xml`, `txt`, `csv`, `pdf`, `zip` and the like, plus the symbols
`gzip`, `multipart_form` and `url_encoded_form`) and those GitLab registers
(`diff`, `patch`, `markdown`, `md`, `mov`, `ogv` and `ico`). GitLab compares
these with letter case; this check does not, so `jon.PNG` is shown by host.
Below the top level, a subgroup may not start a project wildcard route
(`ILLEGAL_GROUP_PATH_WORDS`): `-`, `badges`, `blame`, `blob`, `builds`,
`commits`, `create`, `create_dir`, `edit`, `files`, `find_file`, `new`,
`preview`, `raw`, `refs`, `tree`, `update` or `wikis`, or a subgroup sequence
`environments/folders`, `gitlab-lfs/objects` or `info/lfs/objects`, compared
without letter case. Any other top-level route name is a valid subgroup, so
`/groups/platform/help` is `platform/help`, while `/groups/platform/badges` is
shown by host. GitLab documents 20 subgroup levels without saying whether the
top-level group counts, so a deeper path is shown by host. GitLab documents
no exception for names created under older rules, such as a leading `_` or
consecutive special characters, so those are shown by host too.

A name longer than 200 characters, or a URL with a percent escape, `+`, a
matrix parameter (`;`, `=`), a space, non-ASCII text, a backslash, a dot
segment, an empty or extra segment, query or fragment, shows only its host,
such as `gitlab.example`, with `Unrecognized identity URL` beneath it, even when
the provider allows that name. Its decision still applies to its exact URL. No
part of an unrecognized path is shown, because any path segment can be an
opaque token. A conflict is named by its GHES login or team slug only when the
target URL is exactly `{origin}/{login}` or `{origin}/orgs/{org}/teams/{slug}`
with a plain authority, read the same way.

The same group can be pending in two organizations, so pending rows are listed
only for the selected destination (`target` and `org` in the address, which
`Open in Mappings` sets): the selected target's pending users, which belong to
the whole instance, and the selected organization's pending teams. A user row
shows its `{GHES host}` under the source, and its editor says `In {GHES host}.
User decisions apply to this GHES instance.` A team row shows
`{GHES host}/{organization}`, and its editor says `In {GHES host}/{organization}.
Team decisions apply to {organization}.` Other destinations with pending names
are linked above the list, after `Other destinations have names that already
exist on GHES without a decision:`, as `{GHES host}/{organization} ({count})`
for an organization's teams and `{GHES host} ({count})` for another instance's
users. Approved mappings stay listed for every organization; an approved user
appears once per instance.

#### Mappings CSV

`Export CSV` beside `Import CSV` opens `Export {user|team} mappings` with the
organization and source identity type, and `Download CSV` downloads that scope
as a file. A user export is the same for every organization on the instance
(`User decisions apply to this GHES instance, so every organization exports the
same users.`). It lists the approved rows and, for GHES, the names still
waiting for a decision, with an empty target and decision (`Names that still
need a decision have an empty target. Fill them in and import the file.`).
Invitations in progress are not exported.

| Identity type | Header |
|---|---|
| GHES user | `source_identity,target_username,decision,source` |
| GHES team | `source_identity,target_team_slug,source` |
| Mannequin login or node ID | `source_identity,target_username` |

- `decision` is `map` or `keep_separate`, the interface words, never `rename`.
  A team has no decision column, because it can only be merged.
- `source_identity` is the exact key only when its exact text is already the
  canonical form of a provider shape at the instance root, built from plain
  characters: `{origin}/users/{slug}` or
  `{origin}/admin/groups/view?name={group}#{PROJECT}` for Bitbucket, and
  `{origin}/{username}`, `{origin}/users/{username}` or
  `{origin}/groups/{path}` for GitLab, recognized as above. A recognized
  display alone is not enough, because URL parsing lowercases the host and
  drops a default port and empty credentials, and the display leaves out a
  Bitbucket context path; any of these can hide a token in text the page
  never shows. Every
  other GHES key is written as `ref:` and the row's opaque digest. Mannequin
  logins and node IDs are written as they are.
- `source` is for people; import ignores it. It is the same text as the page
  display. When there is no recognized name it is `{host} (unrecognized identity URL)`: no path, query or
  fragment text is written. A value that a spreadsheet would read as a formula
  (starting with `=`, `+`, `-`, `@`, tab or carriage return) is written with a
  leading `'`.

Import accepts the two-column header as before, or the exported header; the
`decision` column (users only) and the `source` column are optional but keep
that order. A `ref:` resolves only to a row still listed for the same target,
organization (or instance, for a user) and identity type, so a ref from another
scope or a removed row is refused with `CSV row {n}: No listed identity matches
this ref; export the CSV again.` A GHES row with an empty target and decision
stays undecided and is counted, not saved; a target without a decision is
refused with `Enter map or keep_separate as the decision.` The result reads
`Saved {n} mapping(s).`, followed by `{m} left undecided.` when there are some.
A file with no decision to save is refused with `The CSV has no decisions to
save. Fill in {target column} for a row.` Every other rule is unchanged: the
file is strictly decoded, at most 500 rows and 256 KiB, a padded or malformed
row refuses the whole file by row number, a duplicate (including a ref and its
key) is refused, and saving never replaces a different saved decision. So a
file imported unchanged saves the same decisions on the same exact keys, and
filling in its pending rows decides them.

The download is a `GET` of `/mannequins/export`, an administrator route like
the page. Its response is `no-store`, and the audit record
`migration.identity_mappings_exported` keeps only the scope and counts (rows,
pending rows and rows written by ref), never a key or display.


### Migration detail, when a decision is still missing at import

If GHES reports a conflict the preflight did not, the run ends **Failed**, not
**Review required**.

- Status line: `Failed: {n} decisions needed` (`1 decision needed` for one),
  followed by `Nothing was imported. The prepared archive is kept on GHES.`
- One page-level alert headed `{n} names already exist on GHES`, naming each
  identity and the conflict: `jsmith already exists on {GHES host}.` for a
  user and `project_admin_access already exists in bitbucket-migration-test.`
  for a team, or `admin is reserved on {GHES host}.` for a user whose source
  login, or the GHES login it was reported against, is reserved. The name is
  the existing GHES login or team slug, or, when GHES
  reports none, the source's display from Mappings, with `(unrecognized
  identity URL)` after an unrecognized one. At most 200
  names are listed, followed by `And {m} more.`; the count stays exact. The
  alert ends with `Decide each one in Mappings, then restart from mapping.`
- Actions: `Open in Mappings` (the migration's target and organization) and
  `Restart from mapping`. There is no remote status confirmation dialog for
  this state.
- The recorded failure reason, shown in lists, reads `{n} decisions needed
  before GHES import {GUID}: {name} already exists on {host}; {name} already
  exists in {org}. Nothing was imported. The prepared archive is kept on
  GHES.`, naming at most five and ending the list with `and {m} more`.
- The event log records `{n} names already exist on GHES without a decision`.
- A kept-separate login that already exists
  on GHES stops the same way, before any `map` or import call, naming the
  chosen name: `jsmith-bitbucket already exists on {GHES host}.` The decision
  stays approved; the administrator edits it in Mappings and restarts from
  mapping. Because a user decision covers the instance, this also happens when
  an earlier import already created that suspended user and a later import
  reports the same person: the toolkit cannot tell that account from someone
  else's, so it stops rather than guess, and the administrator edits the
  decision to `Map to` the login the earlier import created.
- Operators with scoped access see the ordinary failure without names;
  Mappings is an administrator page.

#### Behavior

- Keep separate is `ghe-migrator`'s `rename`, which it documents for users.
  The mapping CSV sends a kept-separate user as `rename` to
  `{GHES web URL}/{login}`; map is unchanged. A team is always sent as `merge`
  to `{GHES web URL}/orgs/{org}/teams/{slug}`, never as `rename`; a separate
  team decision that somehow reached the map stops the run before `map`.
- Before each mapping pass, every approved user decision among the reported
  users is checked against GHES with the site administrator token: a mapped
  login must exist, and a kept-separate login must not. Only a 404 proves a
  login is free. A lookup that fails otherwise stops
  the run like any other mapping-phase failure, before the `map` call.
- `ghe-migrator` reports a reserved login as a conflict with no target, so an
  undecided one stops like any other missing decision, in every edition.
- The stop applies to every GHES edition. Bitbucket applies approved mappings
  first and stops on the conflicts GHES reports afterwards; GitLab stops on the
  first conflicts read or on conflicts revealed by a mapping pass. In both,
  every earlier `ghe-migrator` call has completed, so the outcome is known and
  no import call is made.
- The GUID and the mapping checkpoint are kept. `Restart from mapping` reuses
  the prepared archive and re-reads conflicts for that GUID; it does not
  export, transfer or prepare again.
- The appliance is released for other imports. A failed migration still holds
  the rest of a serialized batch until it is resolved.
- Each conflicting user and team is recorded as pending in Mappings.
- A GitLab project that this run archived for export stays archived through the
  stop and through `Restart from mapping`, because the prepared archive is the
  export that restart imports. It is unarchived once, when that import
  finishes or fails for another reason. A project that was already archived
  before export is never unarchived. Other failures keep their existing
  release.
- The exact reported `source_url`, including its query and fragment, is the
  key a mapping is recorded, saved and matched against. Nothing is trimmed or
  normalized: two URLs that differ only in query, fragment, group name, project
  key, letter case (scheme, host or path), an explicit default port or
  percent-encoding are separate identities, and an approval applies only to its
  own exact URL. SQLite compares the key byte for byte. URL parsing is used only
  to validate a key and to build its display, never to rewrite it. The
  key goes back to `ghe-migrator` in the mapping CSV and otherwise stays in
  SQLite, except that an administrator's Mappings CSV export writes a key whose
  exact text is a canonical provider shape (see Mappings CSV). Page data, form fields, form results, events, failure reasons, audit
  records and logs carry only the display above; forms refer to a row by an
  opaque digest that the server resolves again.
- A reported URL is rejected as a key when it is not HTTP(S), has credentials
  before the host, has control characters or surrounding space, or is longer
  than 2048 characters. A rejected URL still stops the run and is named by its
  host only, but it is not recorded; manual discovery lists it the
  same way. Stored values that would be rejected are ignored when read.
- `ghe-migrator` output is never trimmed. A conflicts or mapping-records row
  whose `model_name`, `source_url`, `target_url` or action has whitespace at the
  start or end, or control characters, stops the run before any further `map`
  or import call: `GHES import {GUID} stopped at a malformed ghe-migrator
  conflicts record {n} for user {display}: source_url has whitespace at the
  start or end. Nothing was imported. The prepared archive is kept on GHES.`
  The row is named by its record number, type and safe display only. Like a
  decision stop it ends **Failed**, keeps the GUID, the mapping checkpoint and
  a GitLab lock this run took, and records nothing from that output. Manual
  discovery refuses the same output with `Nothing was recorded.` and the same
  row name. The post-import failure audit only counts rows and is not checked.
- In Mappings, a typed or CSV source identity, target, Bitbucket username or
  group name with whitespace at the start or end or control characters is
  refused, not trimmed. One such CSV row refuses the whole file, naming the
  row number.
- Keys are UTF-8 text decoded once from all of their bytes, so a character
  split across SSH data chunks or archive stream chunks stays intact. Invalid
  UTF-8 is refused, never replaced:
  - `ghe-migrator conflicts` or `audit -m` output with invalid bytes stops the
    run like a malformed row: `GHES import {GUID} stopped: ghe-migrator
    conflicts output is not valid UTF-8. Nothing was imported. The prepared
    archive is kept on GHES.` (`mapping records` for the audit). Only a read
    that exited successfully is checked, so the outcome is known. Manual
    discovery refuses it with `Nothing was recorded.` and the same message.
  - A Bitbucket archive manifest with invalid bytes is not used; the import
    reads the GHES mapping audit instead, as for any unreadable manifest.
  - An uploaded Mappings CSV with invalid bytes is refused with `The CSV file
    is not valid UTF-8 text. Nothing was saved.` A leading BOM is still dropped.
  - A Mappings form (save, edit, remove, approve, invite, check, apply or
    discover), URL-encoded or multipart, whose text fields would not decode
    exactly from their bytes is refused before anything is saved or looked up:
    `The form has text that is not valid UTF-8. Nothing was changed.` This
    covers invalid bytes and a multipart field whose leading U+FEFF would be
    dropped. An authentic U+FFFD is kept as text. File parts keep the CSV rule
    above.
  - Messages name the command, manifest type or file only, never its bytes.
    Other `ghe-migrator` output (prepare, import, unlock) is only logged or
    searched, so invalid bytes there are replaced and do not change the result.
- A key is never text with an unpaired UTF-16 surrogate, which URL parsing,
  CSV parsing, SQLite and the map CSV would each silently rewrite as U+FFFD.
  A Bitbucket archive manifest URL decoded from a lone `\ud800`-style JSON
  escape makes that manifest unusable, so the import reads the GHES mapping
  audit instead. `ghe-migrator` output with one stops the run as a malformed
  `conflicts output` (or `mapping records output`) without naming a row.
  Mappings refuses such a source identity, target, Bitbucket username or
  group name, or CSV text, by field name only. Escaped surrogate pairs and an
  authentic U+FFFD are kept exactly.
- Any other stop during mapping keeps its existing handling. A conflict that
  remains after an approved mapping, an interrupted `map` call, and a repeated
  mapping still end in **Review required**.

## Wording rules

- Say `names already exist on GHES`, not `conflicts`, in headings shown to
  operators. `Conflict` may appear in event details.
- Say `keep separate`, never `rename`, in the interface. `rename` is the
  `ghe-migrator` term and appears only in logs and CSV.
- Never say a person `left` or is `former`. Say `deactivated in Bitbucket` or
  `blocked in GitLab`, which is what the source reports.

## Acceptance checks

An implementation is acceptable only when all are true:

1. Each state below has an end-to-end test and a screenshot at 1280×800,
   1024×768, and 390×844 attached to its pull request: no conflicts (section
   absent); groups awaiting approval; needs-review rows with missing evidence;
   all decided; partial launch; failure at import with a named cause.
2. Wording in the interface matches this spec.
3. A person with missing evidence is never in a mapped group, for every
   provider edition. A test covers each edition's evidence fields.
4. An unapproved user or team at import time ends `failed` with each name and
   zero import calls, for both Bitbucket (mappings upfront) and GitLab
   (conflicts first).
5. The section follows Migration Workbench: no nested cards, no decorative
   pills, a segmented control for each two-option user decision, and amber
   only for the team-access consequence.
