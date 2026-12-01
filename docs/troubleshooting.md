# Troubleshooting

Each section gives a symptom, the evidence to collect and the safe next action.
Setup lives in [Deployment](deployment.md) and [Configuration](configuration.md).

## Readiness Fails

**Evidence:** logs, `/api/health` and `/api/ready`. Healthy but not ready usually
means database setup, write access or the data-directory lock failed. A second
process on the same `DATA_DIR` is refused by design; never delete the lock.
**Next:** confirm only one dashboard uses the volume and `/data` is writable by
the application user.

## Login Loops Or POST Origin Errors

**Evidence:** the browser URL and the configured `ORIGIN`.
**Next:** set `ORIGIN` to the exact browser URL, including scheme and port
(`127.0.0.1` and `localhost` differ). Never disable origin protection. Bootstrap
values only create the first administrator; to recover a password, have an
administrator reset it in **Manage users**, or stop the dashboard and run
`bun run auth:reset --username <administrator>`.

## Another Device Cannot Reach The Dashboard

Compose publishes on `127.0.0.1`. Set `GH_MIGRATE_PUBLISH_HOST=0.0.0.0`, recreate
the services, and allow port 3000 only from the intended network. On WSL2, use
mirrored networking or forwarding, and allow the port in Windows Defender
Firewall, including the Hyper-V firewall.

## Provider Or Route Is Unavailable

**Evidence:** **Setup → Targets** shows each provider, credential and route
without secrets.
**Next:** a GitHub App needs its ID, private key and installation ID together.
GHES routes for GitLab and Bitbucket Data Center need the exporter override and
image; the base Compose file starts healthy without them. Recreate the services
after changing `.env`.

## GitHub Rejects Target Access

**Evidence:** the HTTP status in the event or page message.

A `401` means GitHub rejected the PAT or App token; replace it or check the App
installation. A `403` means it cannot see the organization, mannequins or members,
or cannot create attribution invitations; grant that permission.

**Mappings** uses the GHEC target credential, or `GHES_TARGET_ADMIN_PAT` for
GHES. While the GHEC credential is unavailable, **Refresh** and **Send
invitations** are disabled and unchecked rows read **Status unavailable right
now**.

## An Invitation May Have Been Sent

A mannequin row reading **Invitation may have been sent · check GitHub before
sending again** had an unknown outcome. Check the organization's attribution
invitations in GitHub. Do not resend until you know none is pending.

## Repository Analysis Does Not Advance

**Evidence:**

```sh
docker compose ps profile-analyzer
docker compose logs --tail=100 profile-analyzer
docker inspect --format '{{json .State.Health}}' "$(docker compose ps -q profile-analyzer)"
```

Look for clone, authentication, lease, cleanup or phase-timeout errors.
**Next:** confirm the analyzer shares the dashboard's `DATA_DIR` and its
`ANALYSIS_DIR` is writable with room. Fix the cause, then run
`docker compose restart profile-analyzer`. An interrupted job is reclaimed after
its lease expires. Retry failed jobs from the profile page. For
`insufficient_workspace`, free or add space first; see
[Repository Analysis](deployment.md#repository-analysis).

## SSH Or Archive Transfer Fails

**Evidence:** the host, port, username, key and pinned SHA-256 fingerprint, and
whether `ARCHIVE_DIR` is absolute and backed by `EXPORTER_ARCHIVE_VOLUME`.
**Next:** fix the setting or archive size limit and retry. Never bypass host-key
verification.

## A Migration Requires Confirmation

`reconciliation_required` (**Review required**) means a remote write may have
happened and the dashboard cannot prove it.

**Evidence:** the source, target, event log and, for GHES, the saved import GUID
on the appliance (`ghe-migrator audit -g <GUID>`). A missing repository does not
prove the import never ran.
**Next:** do not submit another import or clear the checkpoint. Once the remote
operation is inactive and the appliance lock is free, an administrator chooses
**Confirm remote status** and types the exact `<targetOrg>/<targetRepo>`. The
migration becomes failed and the checkpoint is kept. If GHES never started an
import, it can then be restarted; once an import started (a saved GUID), restart
stays unavailable.

What a stopped GHES job holds:

- **Appliance.** A **Review required** GHES import holds every GHES migration on
  the appliance until it is confirmed.
- **Batch.** In a GitLab or Bitbucket Data Center → GHES batch, any failed or
  **Review required** member keeps its queued siblings waiting. An ordinary
  failed member is fixed with **Restart**; its siblings run after it.
- **Failed Bitbucket import that cannot restart.** A failed Bitbucket Data Center
  → GHES attempt whose import already started has no **Restart**. After
  verifying it is inactive, an administrator releases the batch with
  `POST /api/migrate/:id/confirm-restart` and
  `{"confirmation":"<targetOrg>/<targetRepo>"}`. The attempt keeps its GUID and
  checkpoint and stays unrestartable.

## Live Progress Disconnects

The UI reconnects from a durable event cursor, and reloading is safe. Check proxy
buffering and idle timeouts for `text/event-stream`, and keep `Last-Event-ID`.

## Collect Diagnostics

Record the dashboard version, provider and target, migration or profile ID,
final state, relevant events and sanitized logs. Never include tokens, private
keys, session cookies or archive contents.
