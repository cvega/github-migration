# Setup: sources and targets by edition

Approved design for the Setup page after "One source connection per edition". Reference only; this PR is never merged.

## Header

"N of 6 sources connected" and "N targets ready" replace the generic "Sources ready / Targets ready" badges.

## Sources

- One bordered list, grouped by vendor. Each vendor group has a header row: the vendor logo (20px) and the vendor name ("GitHub", "GitLab", "Bitbucket").
- Under each vendor, two rows: cloud then self-hosted (GitHub.com, GitHub Enterprise Server; GitLab.com, GitLab Self-Managed; Bitbucket Cloud, Bitbucket Data Center). Each row: a small cloud or server glyph, the edition name, a "Cloud" or "Self-hosted" pill, and status on the right.
- Connected rows expand to three facts: Host (monospace, host only), Scope in plain words, and one source-specific fact (Credential: "Personal access token", "GitHub App", "Site administrator token"; GitLab: Archive storage; Bitbucket DC: Export transfer).
- Scope wording when the list is empty: "All organizations this token can reach" (GitHub.com), "All organizations on this appliance" (GHES with a site-admin token), "All groups this token can reach" (GitLab Self-Managed), "All projects this account can reach" (Bitbucket DC). GitLab.com and Bitbucket Cloud show their required group or workspace. When a list is set, show the names.
- Not connected rows are one line, muted: "Not connected · How to connect" (anchor to the help below). No settings names on the row.
- A GHES source that points at the same host as the GHES target shows "Same appliance as your GitHub Enterprise Server target." When a GHES target is configured and the GHES source is not, the GHES source row shows: "Your GHES target <host> can also be a source. Set GITHUB_SOURCE_URL to it and reuse its site-admin token to profile every organization on the appliance."
- "How to connect a source" is one collapsed details block with the settings-block names (GITHUB_CLOUD_SOURCE_*, GITLAB_CLOUD_SOURCE_*, BITBUCKET_CLOUD_SOURCE_*, and the self-hosted blocks without CLOUD_ plus _URL). Settings names appear only here and in error messages.

## Targets

- Cards titled by product with the GitHub logo (18px), a hosting pill and status: "GitHub Enterprise Cloud · Cloud", "GitHub Enterprise Server · Self-hosted". The GHES host moves from the title to the Host fact.
- Facts: Host, Organizations ("All organizations this token can administer" when the list is empty, else the names), Credential.
- "From each connected source" table: one row per connected source with a supported route to this target, naming the method ("GitHub Enterprise Importer", "Archive export, then import", "Archive over SFTP, then import", "ghe-migrator") and its status. Unsupported routes are not listed; the GHES card adds one line: "GitHub sources migrate to GitHub Enterprise Cloud only, so they aren't listed here."
- "Manage target organizations" stays as the section's link.

## Logos

Use the app's existing brand icons unchanged: Octicon mark-github; the simple-icons GitLab and Bitbucket glyphs Setup already uses, in their own colours. The dashed boxes in the mockup are only placement.

![Setup by edition](mockups/setup/setup-editions.png)

## Revision 2: target organizations live in Setup

`/admin/targets` is removed; its job moves onto each target card, and Migrations, Mappings and self-service all read the same list.

- Facts row: "Token reach" replaces "Organizations" ("All organizations it can administer", or "Limited by GHEC_TARGET_ORGS" / "GHES_TARGET_ORGS" when that setting lists orgs).
- An "Organizations" section under the facts, with the caption "Used by migrations, mappings and self-service".
  - Setting empty: chips with a remove (×) button, and "Add an organization" (input with suggestions from the organizations the token can administer, plus an Add button). Adding or removing takes effect immediately, without a restart. An organization the token can't administer is refused with a message naming it.
  - Setting lists organizations: those organizations are the list, shown as read-only chips (no ×, no Add form), with "Set by <SETTING>. Clear it to manage this list here."
- The "Manage target organizations" link is removed.

## Revision 3: only what is connected

Supersedes the "Not connected" rows, the GHES "can also be a source" hint, and the "How to connect a source" block above.

- Sources lists only connected editions. A vendor header appears only when at least one of its editions is connected.
- No "Not connected" rows, no "How to connect a source" or "Connect another source" block, and no settings names anywhere on the page. Connection settings are documented in docs/configuration.md only.
- Header: "N sources connected · N targets ready" (no "of 6").
- The GHES source keeps "Same appliance as your GitHub Enterprise Server target." when the hosts match.
