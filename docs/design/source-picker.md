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

## Revision 2: logos and scope by edition

- Each source row leads with the vendor logo (32px desktop, 28px phone; the app's existing icons: Octicon mark-github, simple-icons GitLab and Bitbucket) with a small round badge at its lower right: a cloud glyph for cloud editions, a server glyph for self-hosted. The badge replaces the separate glyph box.
- "Every <unit>" never shows an input for a self-hosted source (GitHub Enterprise Server, GitLab Self-Managed, Bitbucket Data Center): it lists every organization, group or project the connection can reach, exactly like Bitbucket does today. Cloud editions ask only for what they must: GitHub.com and GHE.com "Enterprise slug" (required); GitLab.com "Top-level group" (required); Bitbucket Cloud uses its configured workspace (no input).
- "One <unit>" field labels: "Organization" (GitHub), "Group path" (GitLab), "Project key" (Bitbucket DC), "Repository" is not offered. Discover namespaces stays under the field.
- Every scope shows the same help line and queue status on all editions ("Profiles every <unit> this source's credentials can reach. No migrations are started." and "N waiting · N failed to start · Refresh queue").
