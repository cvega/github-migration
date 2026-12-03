# Choose a source by edition

Approved design for ipvy.4 (D) in the epic "One source connection per edition". Reference only; this PR is never merged.

## New profile dialog

- "Source" is a radio list, not a select. One row per configured connection: icon (servers for self-hosted, cloud for cloud), edition label, host in monospace, and "Self-hosted" or "Cloud" on the right. Selected row: blue border and tint.
- Only configured connections are listed. Under the list: "Only configured sources are listed. Add a source in Setup" (link to /setup). The "· Setup required" option text goes away.
- Labels: GitHub.com (GHE.com when the cloud URL is ghe.com), GitHub Enterprise Server, GitLab.com, GitLab Self-Managed, Bitbucket Cloud, Bitbucket Data Center. Host comes from the connection's API URL (api.github.com shows as is).
- "Profile scope" becomes "Scope" with "Every <unit>" / "One <unit>" (unit from the provider: project, group, organization, workspace). The help line names the source: "Profiles every <unit> this source's credentials can reach. No migrations are started."
- Changing the selected source clears the target and error, as today.
- Phone: full-height sheet, rows at least 56px tall, host and hosting on one line ("bitbucket.test · Self-hosted"), Cancel and Start profile as two equal 44px buttons in a footer.

## Labels elsewhere

Profiles list, the profile header and migrations show the same edition label with the host underneath (or after it, in a meta line).

## Mappings source filter

One "Source" select beside the Users and Teams tabs. Options: "All sources (N)" and one per source origin that has mappings, "<Edition> · <host> (N)". It filters both tabs; the counts follow the active tab.

![Dialog, profiles list and mappings filter](mockups/source/source-desktop.png)

![Phone](mockups/source/source-phone.png)
