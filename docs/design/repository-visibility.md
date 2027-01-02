# Repository visibility: admin-allowed options

Design reference for letting administrators choose which repository visibilities users may pick. Reference only; this PR is never merged.

## Admin (Setup, each target card)

- New "Repository visibility" section under Organizations on every target card (GitHub Enterprise Cloud, GitHub Enterprise Server), caption "Applies to every migration into this target".
- "Allowed": three checkbox pills, Private, Internal, Public. Checked pills are tinted blue. Unchecking the last checked option is refused; at least one stays allowed.
- When two or more are allowed: "Preselected for users" select listing only the allowed options, plus the line "Users choose between <A> and <B>." (or "Private, Internal and Public").
- When exactly one is allowed: no select; the line "Every repository is created as <Option>. Users don't see a choice."
- Saves on change, no restart; applies to the next migration. A new target starts with all three allowed and Private preselected.
- Stored per target in the database (with the target organization list). No environment setting.

## User (New migration destination step, batch restart, restart)

- Several allowed: "Repository visibility" as a segmented radio group showing only the allowed options, the admin's preselected option selected. Help line: "Only the options your administrator allows are shown." plus ", In a batch, this applies to every repository." in batch mode. The old "Default" / "Keep saved visibility" choice is removed: a visibility is always explicit.
- One allowed: no visibility field at all.
- The review step always shows "Visibility: <Option>", chosen or fixed.

## Rules

- The server enforces the list: a request with a visibility that isn't allowed for its target is refused ("<Option> isn't allowed for <target>"); with one allowed option the server sets it even when the request omits it; with several, an omitted visibility gets the preselected one.
- Applies to everyone who starts a migration, administrators included.

![Admin](mockups/visibility/visibility-admin.png)

![User](mockups/visibility/visibility-user.png)
