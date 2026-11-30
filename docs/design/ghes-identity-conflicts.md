# GHES identity and team conflicts

Map users and teams up front in Mappings; the import stop is a backstop for names nobody mapped.

During migration review, the proposed preflight checks source user names and
group names for the selected GHES destination. A matching name alone cannot
identify the person who owns an account or decide who should gain team access.
User decisions apply across the GHES instance. Team decisions apply within
the target organization. Review saves each choice as an ordinary mapping.

## Review before launch

Place the name check after repository mappings and before source handling.
Use the following states for both single-repository and batch review.

### Names need a decision

Show `<n> names need a decision before launch`. List only the undecided names,
one per row, under `Source name`, `On GHES`, and `Decision`. Show the source
identity and the matching GHES login or team slug using the safe display rules
from Mappings.

- For a user, offer `Map to <existing name>` and `Keep separate`, with neither
  selected. Mapping attributes the person's history to that account. Keeping
  the user separate uses a new login for a suspended user.
- For a team, offer `Merge` with the line `Merging into this team gives its members access to the imported repositories.`
- Limit hints to observable facts. Flag a reserved name or a username that
  matches the GitLab bot username pattern. A hint never selects a decision.

When other conflicting names already have decisions, show
`<m> other names are decided`. Link to the selected destination with
`Open in Mappings`. If the operator attempts to launch while any name still
needs a decision, show `Decide <n> names first` above the launch button.
Launch zero repositories, including those whose names are already decided.

### All names decided

When every conflicting name has a saved decision, replace the rows with
`<n> names already exist on <host>, all decided` and `Review in Mappings`.
Launch can proceed.

### No conflicts

Omit the section when the check succeeds and finds zero conflicts.

### Check unavailable

Say that the name check is unavailable and offer `Check again` to retry for
the selected destination. The operator can still launch. The import-time
mapping check remains the backstop
for conflicts the preflight could not check.

## Existing behavior

### Mappings

Decisions made in review are ordinary mappings. Mappings lists users per GHES
instance and teams per organization, with the saved decision. Team conflicts appear here as pending, the same as
users.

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
  percent-encoding have separate storage keys. At import an exact approval wins.
  A recognized source name can also use an unambiguous approval for an exporter
  spelling on the admitted source instance. Bitbucket team decisions include
  the project key. SQLite compares the key byte for byte. URL parsing is used only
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

### Source collection for review

The backend collector takes the repositories admitted for one source instance,
namespace and destination. Callers must authorize the selection before collecting
and keep results within that destination's mapping scope. For Bitbucket Cloud,
the archive writes users for pull request authors across all states and writes
no teams. Review uses the same repository traversal and exact account URLs as
the archive. An empty collection is complete only after every selected
repository was read successfully. A failed or incomplete read makes the whole
selection unavailable.

Bitbucket Data Center adds historical pull request actors, expands directory
groups and generates access teams. GitLab adds historical issue and merge
request actors, the export user and permission-derived teams. Their repository
membership APIs cannot establish the full archive identity set. Both editions
return unavailable without partial identities. Review should show the
unavailable state for these results. Import-time conflict handling still applies.
