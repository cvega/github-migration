# Bitbucket Data Center to GHES: one-repository pilot

Migrate **one repository** before any batch. The example moves `PLAT/widgets`
from Bitbucket Data Center (**Bitbucket Server** in the dashboard) to
`pilot-imports/widgets` on GHES. A one-shot `bbs-exporter` container writes an
archive; the dashboard copies it over SSH and runs `ghe-migrator`. **The pilot
writes to GHES.** The exporter does not lock Bitbucket, so freeze source writes
for a final cutover.

## Prerequisites

| Where | What you need |
|---|---|
| Bitbucket Data Center 5.14+ | A project key (`PLAT`), repository slug, and a service account that can read the project, clone over HTTPS and read PR and permission metadata, using a password or [HTTP access token](https://confluence.atlassian.com/bitbucketserver/http-access-tokens-939515499.html) |
| GHES web/API | An existing test **organization** with the target name unused, and a site administrator's username and a [PAT issued on that appliance](https://docs.github.com/en/enterprise-server@latest/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) |
| GHES management SSH | The deployment public key added in **Management Console → SSH access**, the appliance host-key `SHA256:` fingerprint from a trusted channel, and a writable staging directory with room for the archive |
| Deployment host | Linux with Docker Engine, Compose v2 and persistent storage. The dashboard and exporter both need DNS, trusted TLS and HTTPS to Bitbucket; the dashboard also needs GHES HTTPS and SSH (normally port 122) |
| Exporter release | The `bbs-exporter` release folder or `.tar.gz` from your migration team or [GitHub Expert Services](https://github.com/services/). The toolkit does not ship it |

No GitHub.com credential or Bitbucket SSH is needed. See GitHub's
[GHES import guide](https://docs.github.com/en/enterprise-server@latest/migrations/using-ghe-migrator/migrating-data-to-github-enterprise-server)
for appliance requirements.

## 1. Configure

In a clean checkout of the release, run
`umask 077 && test ! -e .env && cp .env.example .env` and edit `.env` privately,
replacing the unauthenticated line ([variables](configuration.md)).

```dotenv
COMPOSE_FILE=docker-compose.yml:deploy/bitbucket/compose.bitbucket-exporter.yml
GH_MIGRATE_ALLOW_UNAUTHENTICATED=false
GH_MIGRATE_USER=migration-admin
GH_MIGRATE_PASS='<unique 12-128 character dashboard password>'
ORIGIN=http://localhost:3000

BITBUCKET_SOURCE_URL=https://bitbucket.example.com
BITBUCKET_SOURCE_USERNAME=bb-migration
BITBUCKET_SOURCE_TOKEN='<Bitbucket service-account credential>'
BITBUCKET_SOURCE_PROJECTS=PLAT

GHES_TARGET_NAME='GHES pilot'
GHES_TARGET_URL=https://github.example.com/api/v3
GHES_TARGET_ORGS=pilot-imports
GHES_TARGET_USERNAME=ghes-migration-admin
GHES_TARGET_TOKEN='<PAT for this GHES site administrator>'
GHES_TARGET_SSH_HOST=ghes-admin.example.com
GHES_TARGET_SSH_PRIVATE_KEY='<one-line base64 of the deployment private key>'
GHES_TARGET_SSH_HOST_KEY_SHA256='SHA256:<verified appliance host fingerprint>'

BITBUCKET_EXPORTER_IMAGE=gh-migrate/bitbucket-exporter:1.13.0
EXPORTER_ARCHIVE_VOLUME=pilot-migration-archives
```

The dashboard login, GHES site admin and GHES shell account are separate; base64
is not encryption. The exporter override gives the dashboard the Docker socket.
Configure the source URL once. Its port must be reachable from Docker containers on the machine.

## 2. Build and verify the exporter

Use the release folder (containing `Gemfile.lock`) or tarball; if you have its
SHA-256, compare it first and stop on a mismatch.

```sh
release=/private/bbs-exporter-1.13.0   # or a .tar.gz path
python3 scripts/packaging/build-exporter.py bitbucket "$release"
image=$(docker compose --profile bitbucket-tools config --images bitbucket-exporter)
docker run --rm --pull=never --network none --read-only --user 65534:65534 \
  --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp -e HOME=/tmp \
  "$image" bbs-exporter --version
```

Expect `bbs-exporter 1.13.0`; the dashboard starts one container per repository.
For an approved registry image, set `BITBUCKET_EXPORTER_IMAGE` to its `@sha256:` digest,
pull it and run the same check.

## 3. Start and check

```sh
docker compose config --quiet
docker compose up -d --build --wait gh-migrate profile-analyzer
curl --fail --silent --show-error http://127.0.0.1:3000/api/ready
docker compose exec -T --user app gh-migrate docker version --format '{{.Server.Version}}'
docker compose exec -T --user app gh-migrate test -w /archives
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes \
  -i /secure/ghes-deployment-key -p 122 admin@ghes-admin.example.com \
  'command -v ghe-migrator && test -w /home/admin'
```

Sign in at `ORIGIN`; **Setup → Targets** should show **Ready** for **Bitbucket
Server** on the **GHES** target. None of this tests an import. Then remove the
bootstrap values as in [Deployment](deployment.md#first-start).

## 4. Run the pilot

1. **Profile.** Open **Profile → New profile**, choose **Bitbucket Server**, use
   **Discover namespaces** to pick `PLAT`, and **Start profile**. Confirm the
   report lists `PLAT/widgets`. Profiling only reads the source.
2. **Grant.** Organizations in `GHES_TARGET_ORGS` appear in **Manage targets**.
   For another operator, assign `PLAT` to that destination with **View and
   migrate** in **Manage users → user → Migration access**.
3. **Map.** In **Mappings**, map Bitbucket usernames to existing GHES logins and
   Bitbucket groups to existing teams. Unmapped identities stop the import before
   it writes; see [Getting started](getting-started.md#map-identities).
4. **Migrate.** Open **Migrations → New migration** and select only
   `PLAT/widgets` in **Batch** mode. Confirm the GHES destination and organization.
   On **Readiness**, choose **Dry run** to check source access, destination names,
   visibility, and mappings without exporting or importing. Review the batch
   results and start the pilot from there once the repository is ready.
5. **Check.** After **Succeeded**, compare on GHES the default branch and head
   commit, branches, tags, a representative PR and its attribution, and access.
   For LFS, fetch a real object. Release metadata is not exported.

Approve a larger batch only after these checks pass.

## Stop conditions

| Symptom | Safe next action |
|---|---|
| The profile works but the exporter cannot start or reach Bitbucket | Check the image on the same Docker daemon, the exporter override, archive volume and source port reachability from Docker containers. The dashboard's API access does not prove exporter connectivity |
| Destination missing or **View only** | Check the organization and project allowlists and the user's exact grant. Do not widen credentials to work around a grant |
| SSH authentication or host verification fails | Check the host, port, authorized key and trusted fingerprint. Never disable verification |
| Name or identity conflict | Use an unused name for a new pilot instead of deleting a repository. Map or approve the identity, then retry |
| **Review required** | Stop. Record the migration ID and GHES GUID and have the appliance admin inspect it with `ghe-migrator audit -g <GUID>`. Do not clear the checkpoint or submit another import |

GHES imports run one at a time; a failed or held job keeps its batch queued
([Troubleshooting](troubleshooting.md#a-migration-requires-confirmation)). Keep
`/data` and `/archives`, and before cutover follow
[promotion and rollback](deployment.md#promotion-and-rollback). Restoring the
dashboard does not undo a GHES import.
