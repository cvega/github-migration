# GitLab profile page: before cutover and people to map

Approved design for the epic "GitLab profile: before cutover + people to map" (issues A to D). Reference only; this PR is never merged.

Order on the page: summary tiles, Repository contents, Source storage, Before cutover, people card.

- **Before cutover** replaces the paragraphs under Repository contents and the "Migration risks and coverage" tiles. One row per thing to act on (warning icon: not checked; info icon: review), each with a one-sentence action and an optional link. Items that were checked and are zero go into one green line. When nothing needs attention the section is a single line.
- **Tiles** for approval rules and pull mirrors show amber "Not checked" when the data is unavailable. The membership tile shows "N scopes · View" and opens the membership panel under the grid.
- **People card** is last on the page: "N people and M teams to map" with Map people, or "Everyone is mapped" with View mappings and Start a migration.
- The People and teams strip, its "Counts by repository" list, and the hook and deploy-key explanations are removed.

`[size]` and `[n]` are placeholders, not designs for missing data.

![Profile page with checks and people to map](mockups/profile/profile-gitlab.png)

![Membership panel open, and the all-clear state](mockups/profile/profile-states.png)

## Bitbucket Data Center

Same structure, with Bitbucket's own checks. Before cutover rows come from what the Bitbucket profile collects: repositories using Git LFS (check: LFS objects are pushed separately after import), forks (review: they arrive as standalone repositories), archived repositories, repositories without a default branch, and unknown sizes. The clear line lists what was checked and is fine. The People and teams strip and its per-repository counts are replaced by the same people card. Build migration plan is unchanged and follows the people card.

![Bitbucket profile page with checks and people to map](mockups/profile/profile-bitbucket.png)

## Assigned profile catalog refresh

While an operator has **Source profiles** visible, refresh the assigned catalog every 15 seconds. A newly completed profile appears in the current results if it matches the operator's assignment and search. Keep the current search, page, and expanded rows during refresh. Stop the timer when the page is hidden or the operator navigates away.

Refresh only the catalog's existing scoped load through targeted SvelteKit invalidation. The Profile detail page keeps its existing refresh behavior.
