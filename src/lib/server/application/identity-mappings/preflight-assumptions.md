# GHES name preflight: what the offline tests assume

Every test of the preflight is offline. The source APIs, the GHES user export
and the GHES team listing are in-process fixtures written from provider
documentation, not recorded from a live system. Until a live check confirms
them, treat each of these as an assumption:

| Assumption | Where it matters | If it is wrong |
|---|---|---|
| `ghe-user-csv -o` prints one user per row with the login first and the email second, with or without a header row naming `login` and `email` | [`user-export.ts`](../../migrate/ghes/user-export.ts) | The export is refused as unreadable and the check fails visibly; no login is treated as free |
| The site administrator token can list every team of the target organization, secret teams included | [`ghes-directory.ts`](ghes-directory.ts) | A team the token cannot see is not found; the import stop still names it |
| gl-exporter writes a user's and a group's GitLab `web_url` as the archive's source URL | [`gitlab/identity-evidence.ts`](../../source/gitlab/identity-evidence.ts) | A decision is saved under a key the import does not report; the import stops on that name as undecided |
| bbs-exporter writes `{origin}/users/{slug}` for a user and `{origin}/admin/groups/view?name={group}#{PROJECT}` for a group | [`bitbucket/identity-evidence.ts`](../../source/bitbucket/identity-evidence.ts) | As above |
| GHES reports a team conflict when the group name's slug equals an existing team slug in the organization | [`ghes-evidence.ts`](../../../migrate/ghes-evidence.ts) | A team conflict is missed or a group that would not conflict is listed; the import stop decides |
| GitLab's member `state` is one of `active`, `blocked`, `ldap_blocked`, `blocked_pending_approval`, `banned` or `deactivated`, and `GET /users/:id` reports `bot` | GitLab collector | An unknown state or a missing flag is missing evidence, so the person needs review |
| Bitbucket Data Center user records carry `emailAddress`, `active` and `type` (`NORMAL` or `SERVICE`) in permission and pull-request listings | Data Center collector | A missing field is missing evidence, so the person needs review |
| Bitbucket Cloud marks an app account `app_user` and a person `user`, and reports `account_status` on `GET /2.0/users/{uuid}` | Cloud collector | As above |

The users an exporter puts in an archive can be more than the preflight lists:
it reads members, permission holders and pull-request participants, not every
commenter. The import stop is the backstop for the rest.

The browser tests of the review stage answer the name check, approvals,
decisions and launch in the browser with the shapes the server returns, because
the e2e server has no source or appliance to read. The e2e GHES target is
configured from inert placeholders so the wizard can select it.
