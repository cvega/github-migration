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
