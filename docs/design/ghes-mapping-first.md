# Mapping first for GHES migrations

Design reference for deciding every person and team before a migration to GitHub Enterprise Server, for Bitbucket Data Center and GitLab alike. Reference only; this PR is never merged. It replaces GitLab's mid-import mapping. Teams come over, the exporters are unchanged, and archives are never edited.

## Why

Verification found GitLab imports creating teams under their source names, with repository access nobody approved, because GitLab decided only what ghe-migrator reported as conflicts. Bitbucket already decides up front. Both providers now follow one rule: decide first, then migrate, and give ghe-migrator an explicit decision for every person and team in the archive.

## Profile

- People and teams come from the source APIs, never from Git. The profile collects the same set the exporter carries: everyone who authored, reviewed, approved, merged, commented on or was assigned to a pull request, merge request or issue, project and group members, and the teams with their repository access.
- Today's profile collects fewer people (authors, reviewers, members). Widening it is API-only; no clone.

## Mappings: decide before migrating

- Opened from readiness ("Review suggestions") or the Mappings page, scoped to the batch's projects and target.
- Heading: "<n> people and <k> teams need a decision", with the source projects, the target and the profile date.
- Suggestions, grouped:
  - "Matched to an existing GHES account": same login or verified email. "Map to @<login>", with the reason ("Same email: <email>").
  - "Keep as former users": no GHES account. A new suspended account keeps their history and uses no seat. Named the way GHES names people through SSO, from their email (john.doe@corp.example becomes @john-doe); without an email, from the source username.
  - "Needs your choice": more than one possible account, or the name belongs to someone else on GHES. Never decided automatically.
  - "Teams": "Merge into <org>/<team>" when a team with that name exists in the target organization; otherwise "Create <org>/<team>", with its members and repository access as exported.
- Each row has "Change". One button approves every suggestion: "Approve <n> suggestions"; rows that need a choice are left out and named beside it.
- Decisions are saved once and reused by every later import to the same GHES instance.
- Note on the page, "If a former user joins later": unsuspend the account in GHES Site admin and use "Update SAML NameID" to link their sign-in; with SCIM provisioning that field can't be edited, so link them through the identity provider. The page keeps which source person each placeholder belongs to.

## Readiness

- Blocks launch until everyone in the batch is decided: "<n> people and <k> teams in this batch need a decision", "<m> have a suggestion ready. Launch opens once everyone is decided.", with "Review suggestions" and a disabled "Start migration".
- When everything is decided, today's "All people and teams are mapped" line shows.

## Safety check before upload

- After export, the app checks that every person and team in the archive has a decision. Normally it passes unnoticed.
- If not (someone commented after the profile ran, or the migration credential sees more than the profile's), the import stops before upload in Needs review, keeps the export, and names them: "<count> people in this export have no decision: <names>. Nothing was uploaded and the export is kept. Decide on them, then continue." Actions: "Review <count> people" and "Continue import" (enabled once decided; continues from the kept export without exporting again).
- At import, the mapping sent to ghe-migrator holds a decision for every person and team in the archive, not only reported conflicts. Nothing takes ghe-migrator's defaults.

![Mappings: decide before migrating](mockups/mapping-first/mapping-suggestions.png)

![Readiness and the safety check](mockups/mapping-first/mapping-check.png)
