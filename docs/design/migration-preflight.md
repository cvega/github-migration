# Migration preflight and import failures

These messages appear where a migration's failure reason already shows (batch row and migration detail), through KnownFailure. No new layout. Each says what happened and what to do next. Sizes: GB, one decimal under 10 GB, whole numbers above, always rounded up for "needs" and down for "available". <repo> is the source path as shown elsewhere in the app; <target> is the GHES organization; <host> is the GHES hostname.

## Before export (lfqn)
- Archive volume too small: "Not enough space to export <repo>. It needs about <N> GB free on the archive volume and <M> GB is available. Free up space or wait for running exports to finish, then restart."
- No profiled size: "<repo> hasn't been profiled, so its export size is unknown. Profile it, then restart."

## Before upload (lfqn)
- Appliance too small: "Not enough space on <host> to import <repo>. It needs about <N> GB free and <M> GB is available. Free up space on the appliance, then restart."

## Before upload (GHES visibility safety)
- Source visibility too open: "<repo> is <Public> at the source, and GHES imports keep the source's visibility, so it would be readable on <host> before it could be made <Option>. Choose Public, or make it private at the source, then restart."
- No verifiable visibility in a new export: "<repo>'s export doesn't show the repository's visibility, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it."
- Resumed migration that already uploaded, archive can't be verified: "<repo>'s archive was sent to <host>, but its visibility can't be confirmed because the local copy can't be read. The import was stopped before it ran, so nothing was imported. Ask an administrator to discard this migration, then start a new one."

## Before upload (item 4)
- No owning organization: "<repo> belongs to a personal namespace, and GHES imports need a repository owned by a <GitLab group | Bitbucket project>. Move it into one, profile it again, then restart."
- Owner not found in export: "<repo>'s export doesn't show which organization owns it, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it."

## After import (qw74 and item 4)
- Visibility not applied: "<repo> was imported to <target> but stays locked because its visibility couldn't be set to <Option>: <reason>. Set the visibility on <host>, then unlock it." <reason> is one of: "<target> doesn't allow internal repositories", "GHES didn't confirm the change".
- Repository not confirmed: "<repo> was imported, but <host> didn't confirm it as <target>/<repo>, so it stays locked. Ask an administrator to check the import on <host> before continuing."
- Wrong owner after import: "<repo> was imported to <actual owner> instead of <target> and stays locked. Ask an administrator to check the import on <host> before continuing."

## Rules
- Preflight refusals write nothing to the target; the migration can be restarted as is.
- After-import failures never unlock the repository.
- No provider text in messages; reasons come from the closed set above.
