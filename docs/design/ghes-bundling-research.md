# GHES multi-repository export

**Take per-Bitbucket-project and per-GitLab-group bundling to a test appliance. Defer implementation until that import succeeds.** Five repositories fit in one archive on each route, and shared users and teams appeared once. Both exporters also returned success with a requested repository missing. Before any target write, compare the exact admitted repository set with the archive records and Git directories, and resolve the mappings for the whole set. One missing member should stop the bundle and identify the repository to the operator.

## Experimental boundary

The runs used five existing repositories from one project on bitbucket.test and five from one namespace on gitlab.test. Each provider exported the same five separately and together. The Bitbucket project had minimal metadata. The GitLab sample included issues, pull requests, comments and wikis.

The inspected dashboard launcher was at main revision `859f14f`. The build contexts were the Compose default `bbs-exporter-1.13.0` and the configured `gitlab-local/gl-exporter-1.7.17`. Runs used the configured local images `gh-migrate/bitbucket-exporter:1.13.0` and `gh-migrate/gitlab-exporter:1.7.17-pilot-ca`. The Docker settings matched the launcher’s read-only root, output owner UID/GID, restricted 1 GiB tmpfs, dropped capabilities, no-new-privileges, 256 PIDs, 2 GiB memory, 2 CPUs, source host override, trusted CA and environment-only source credentials. Each run had its own writable output directory mounted at `/workspace`.

Inspection traced inventory, metadata collection and Git fetches before execution. Bitbucket excluded releases as in the launcher. GitLab used `--lock-projects=false` throughout. Experiments ended at local archive inspection.

## Manifest and archive contract

Both images advertised `-f FILE` and `--manifest FILE` in their help output. Write two CSV fields per repository, without a header or comments. Bitbucket expects project key and repository slug. GitLab expects namespace path and project slug. Bitbucket’s `--fetch-repos` printed a generation notice and wrote `repositories.csv` in its working directory. That file had 247 sorted, two-column rows with no header. Filter the list to the operator’s selection.

Both parsers treated a two-column header as another lookup. With one valid row following the header, both exited 0 and exported that repository. A one-column comment before the valid row caused Bitbucket to exit 1 without an archive. GitLab logged the missing project field, skipped the row and exited 0.

Each five-row manifest produced one gzip tar with five repository records and five bare Git directories under `repositories/<owner>/<repo>.git`. GitLab also included five wiki Git directories. Both wrote `schema.json` (1.2.0), `urls.json`, logs and numbered JSON arrays by record type. Both writers page at 100 records per file. Repository records reference owners and collaborators, organization records carry membership, and team records carry members and per-repository permissions.

| Measured on the same five repositories           | Bitbucket Server |  GitLab |
| ------------------------------------------------ | ---------------: | ------: |
| Five individual archives, total compressed bytes |           62,611 | 114,321 |
| One bundled archive, compressed bytes            |           43,994 | 105,633 |
| Five sequential runs, total wall seconds         |            12.09 |   31.98 |
| One bundled run, wall seconds                    |             2.88 |   19.82 |
| Bundled regular-file payload, uncompressed bytes |          342,740 | 286,679 |
| Sampled bundled tmpfs high-water mark, KiB       |              932 |   2,864 |
| User records, sum of singles → bundle            |            5 → 1 |  15 → 3 |
| Organization records, sum of singles → bundle    |            5 → 1 |   5 → 1 |
| Team records, sum of singles → bundle            |            5 → 1 |  10 → 2 |

For each provider the set of source record URLs for repositories, users, organizations and teams matched the union of the singles. Each bundled team had five permission entries. These counts establish deduplication for shared source identities in one group. Destination identity matching remains an import question.

Timings include container startup. Tmpfs usage was sampled about every 100 ms in a separate repeat and is a lower bound on the peak. Budget for simultaneous staged clones, metadata, logs and caches in tmpfs plus the final compressed archive on the output filesystem. Neither parser imposes a repository-count cap. The 1 GiB staging limit, container memory and available archive space constrain real bundles. These small fixtures do not establish a safe maximum group size. Bitbucket defaults to 20 worker threads for concurrent detail requests inside a repository and iterates manifest rows sequentially. Five rows with `--max-threads 1` took 2.78 seconds and retained the same record counts. This single trial on sparse repositories cannot size a production thread pool.

## Failure behavior

| Experiment                           | Bitbucket Server                                                   | GitLab                                                                                                                         |
| ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Valid row plus absent repository     | Exit 0, archive contains one repository                            | Exit 0, archive contains one repository                                                                                        |
| Absent repository only               | Exit 1, no output archive                                          | Exit 1, no output archive                                                                                                      |
| Source credentials omitted           | HTTP 401, exit 1, no archive                                       | HTTP 401, exit 1, no archive                                                                                                   |
| Forced main-repository clone failure | Git transport disabled for HTTPS in the client, exit 1, no archive | API token retained, HTTP clone username omitted to select the dev source’s SSH clone path without an agent, exit 1, no archive |

Anonymous failure tested authentication. There was no separate scoped credential for a mixed manifest with one visible and one forbidden private repository. From the lookup code, a permission-hidden 404 can take the same skip path as a missing repository. An explicit 403 during repository lookup falls outside that skip path. A main-repository clone exception interrupts the export before the final tar step, even if earlier rows have staged data. Disk exhaustion during tar creation was untested. An existing output file alone cannot establish success or completeness.

## Locking and import order

GitLab’s transient mode was inspected in the project locker and manifest loop only. It issues archive requests before export and intends to unarchive later. The unlock loop checks for a project **already unarchived** before requesting unarchive, so a project it just archived can remain locked. The manifest and individual project paths also share one lock-state flag, with no guaranteed cleanup on a raised export error. Keep this mode out of a bundling pilot.

Both exporters describe their output as input for ghe-migrator. Bitbucket stages resources and emits each type in pages ordered by its export order field and insertion ID. GitLab emits records as each project is processed, sorts stored issue, merge-request and commit-comment data by creation time, and finalizes teams after the project loop. Neither writer establishes the appliance’s record processing order, conflict policy or transactional boundary.

## Phase 2 questions for a disposable appliance

1. Does prepare/map/import accept all five repositories in one migration and resolve each shared user, organization and team once? Compare Git refs, wiki refs, attribution, memberships and per-repository grants against the five single imports.
2. Which record types and dependencies does the appliance report? Can one missing mapping, existing repository name or shared-team conflict be identified before any repository is imported?
3. After a mid-import failure or lost response, which repositories actually exist, what status is attributable to each, and can the operator resume the saved migration without duplicating work?
4. At realistic repository sizes, what staging space, appliance disk and elapsed time does a bundle require? Use those measurements and the failure scope to choose a bundle size or retain individual imports.

## Phase 2 appliance experiment

The disposable target reported GHES 3.22.5. Both target organization names returned 404 under the authenticated site administrator before creation. Each successful creation supplied the numeric organization ID used to verify subsequent writes. The SSH connection used the configured host key fingerprint. GUIDs, target inventories and unredacted appliance output stayed in private local storage. No source was locked.

The Bitbucket selection comprised five repositories from one project. The GitLab selection comprised five private repositories from one subgroup, each with a wiki. Before target writes, all twelve archives passed a check comparing the selection against both the repository metadata and bare Git directories. The Bitbucket bundle was 43,999 bytes; the GitLab bundle was 71,586 bytes. The GitLab clone initially received HTTP 403 through the host gateway. Repeating the export through the dev proxy on the GitLab container network succeeded with the same credential and exporter image.

### Export staging and Internal visibility

Both exporters create their archive staging directory under the system temporary directory. The bare clones live under its `repositories/` subtree. The output tar goes to `/workspace` on the archive filesystem. A dedicated GitLab fixture contained seventeen 64 MiB incompressible blobs on a separate branch, totaling 1,088 MiB before Git overhead. With the dashboard's 1 GiB tmpfs and 2 GiB memory limit, the exporter exited 1 during Git fetch with a packfile extension error on the full tmpfs. It produced no archive. More free space on the output volume alone would not help this case. A bundle's simultaneous staged clones must fit along with its metadata and other temporary files.

The small initial version of the same fixture had Internal visibility on GitLab. Its archive recorded `private: true`. The resulting GHES repository also reported private visibility. **It landed in the mapped user's personal namespace despite a repository rename targeting the spike organization.** This personally owned source produced one user and one repository record, with no organization record. The submitted mapping named the intended organization and the post-map conflicts report was empty. Import, failed-state audit and unlock all succeeded. The intended URL returned 404. A direct lookup under the mapped account found the unique fixture, and its branch name and Git object ID matched the archive. A fresh audit of the saved GUID reported the repository as `renamed` with that actual personal-namespace URL.

The experiment checked the submitted target and conflicts before import, then verified the actual owner afterward. Those pre-import checks did not establish destination ownership for a personal namespace. The published spike runner now refuses archives without an organization record. The five-repository GitLab comparison used a subgroup-owned archive and all five repositories landed under the intended organization. GitLab returned 404 for the disposable source fixture's numeric ID after cleanup.

### Bitbucket Server results

All five individual imports and the five-repository import unlocked with zero failed audit records. The bundled preparation reported five repositories, one organization, one team and one user. The initial conflicts CSV recommended one user rename. It did not enumerate everything that required an operator mapping. Applying the dashboard's pending-decision function to the actual appliance reports yielded zero pending with all recorded identities supplied and exactly one with the shared user decision withheld. The importer mapped the user to the existing fixture operator, the organization to the spike organization, and the team to a team created in that organization.

Each of the five private repositories had an identical collaborator role, team membership and team grant under both strategies. All five Git endpoints answered successfully but advertised no refs. There were no wiki directories in these source archives, and no destination wiki advertised refs. There were no issues or comments to exercise attribution on this project. These Git and attribution observations describe an empty fixture.

| Bitbucket GHES phase, elapsed seconds | Five singles, sum | One bundle |
| --- | ---: | ---: |
| Upload | 1.52 | 0.36 |
| Prepare | 346.44 | 68.95 |
| Initial conflicts | 346.16 | 70.07 |
| Map | 345.91 | 71.99 |
| Post-map conflicts | 350.17 | 68.56 |
| Import | 358.61 | 74.62 |
| Audit failed states | 345.12 | 69.09 |
| Unlock | 342.53 | 69.98 |

Each phase measures one SSH client operation, including appliance command startup. The separate mapping-record audit, REST checks, inventory comparisons and cleanup are outside the table. The five source archive files totaled 62,588 bytes. On the appliance, a sampled 12,517-byte single occupied 16 KiB, and the 43,999-byte bundle occupied 44 KiB. These are uploaded-file allocations. Shared filesystem free-space readings fluctuated during the experiment, and they cannot identify the importer's peak working set.

### GitLab results

All five individual GUIDs and the bundled GUID completed, audited with zero failed records, and unlocked. Preparation of the bundle reported five repositories, three users, one organization and two teams. The initial conflicts recommended mapping one user and renaming two. Withholding one user decision from the prepared records produced exactly one pending decision before import. The test mapped the three source users to the same existing fixture operator and merged each source team into its own spike-created team. This compares attribution under that explicit mapping. It leaves the case of three distinct destination accounts untested.

- All five Git endpoints advertised identical ref names and object IDs across singles and bundle, 120 refs in each set. All 45 archive branch and tag refs matched the destination object IDs in each strategy. Each archive wiki directory had zero refs. All five destination wiki endpoints were readable with zero refs. A populated wiki remains untested.
- Direct lookups by archive number verified the title and mapped author for all 14 issues and 40 pull requests in each strategy. All 51 issue and pull-request conversation comments matched by parent number, body and mapped author, including multiplicity. An issue-list request had returned HTTP 200 with zero rows despite populated direct lookups, so list length alone would have given the wrong result.
- All five repository visibilities, five collaborator role entries and ten team grant entries matched across the two strategies, including the team member sets. Both organizations contained all five selected private repositories.

| GitLab GHES phase, elapsed seconds | Five singles, sum | One bundle |
| --- | ---: | ---: |
| Upload | 1.79 | 0.42 |
| Prepare | 345.19 | 75.95 |
| Initial conflicts | 347.23 | 71.29 |
| Map | 350.52 | 70.95 |
| Post-map conflicts | 356.31 | 70.39 |
| Import | 371.25 | 85.25 |
| Audit failed states | 356.20 | 69.72 |
| Unlock | 345.05 | 70.16 |

The five GitLab archives totaled 80,460 bytes. The 71,586-byte bundle occupied 72 KiB on the appliance's upload filesystem. From upload through failure audit, 33 samples about 16 seconds apart recorded 4 KiB in the host's `/data/user/tmp` and 8 KiB in `/data/github/current/tmp` for this bundle. During one single import the former directory reached 416 KiB. These shared-directory samples can miss short peaks and omit database and object-store growth. They do not establish an appliance capacity limit.

### Existing repository and recovery on a saved GUID

A separate GitLab run used the same five-repository archive and five fresh target names under the spike organization. The experiment created one empty destination repository and recorded its ID. A destination REST inventory detected the occupied name before upload. The initial conflicts CSV again contained only three users. After mapping the destination organization and repository names, the next conflicts CSV identified the exact occupied repository and recommended renaming it.

For this experiment only, import proceeded with that one known conflict against the verified empty fixture. GHES rejected the import. The failed-state audit returned **zero rows**, while the original repository still had zero Git refs, zero comments and zero team grants. None of the other four names existed. Reading the same GUID's repository audit returned `import` for the occupied record and `rename` for each of the other four. Those pending actions and the destination inventory distinguished this pre-write rejection from a partial import.

One new mapping changed only the occupied record to an unused name. The saved GUID then had no conflicts. Importing the same uploaded archive with that GUID, auditing and unlocking succeeded. All five resulting repositories matched their positive bundle counterparts on Git and wiki refs, comments, memberships, collaborator roles and visibility. The original empty fixture remained at its original name. The repair required neither a rebuilt archive nor a second preparation. Both observations used the GUID whose SHA-256 prefix is `1dcbb990a146`.

This failure occurred before repository creation. A lost import response or a failure after some writes remains untested. A zero-row failure audit alone would have misclassified the observed rejection. After an uncertain write, inspect the saved GUID's record states and each intended destination before deciding whether any work can safely continue.

### Recommendation

Keep one archive per repository as the production unit for now. The five-repository bundles reduced the sum of the timed target phases from 40.61 to 8.23 minutes on Bitbucket and from 41.23 to 8.57 minutes on GitLab. That gain warrants a bounded small-group pilot. Five is the only group size tested here, and even one repository exceeded the unmodified exporter's staging capacity. Neither repository count nor final archive size is a sufficient admission rule.

Before widening the production unit, establish a staged-size allowance with headroom for simultaneous clones, measure a populated wiki, and exercise a failure after at least one repository has been written. A pilot should require a project or group organization record, the exact admitted archive membership, every identity decision, and a destination existence check for every planned name. Restrict personal namespaces until the importer can guarantee the admitted organization owns every resulting repository. Recheck conflicts after applying target mappings. Stop before import on any conflict, and retain the GUID and per-repository observations after an uncertain outcome. This experiment supports same-GUID repair for a verified pre-import name collision only.


### Cleanup

Authenticated reads returned 404 for both spike organizations after their ID-checked deletions. All fourteen uploaded archive paths were absent on the pinned SSH host. The source fixture was absent by numeric GitLab project ID. The unexpected private repository in the GHES user's personal namespace remains pending separate owner authorization for deletion. Its numeric ID, exact full name, saved GUID and matching source Git ref are recorded in private scratch for reconciliation.

## Visibility while an import is locked

**Neither guarantee held: the locked repository was readable over REST, and REST would not change its visibility.** Do not build visibility enforcement on setting visibility between import and unlock. An archive rewrite or another mechanism needs an owner decision.

### Setup

The disposable target reported GHES 3.22.5 with built-in password authentication and private mode on. The fixture was an existing public Bitbucket Server repository in a normal project, so no source write or lock was needed. The exporter recorded `private: false` and an organization record. Preparation reported one repository, one organization, two teams and one user. The map, post-map conflicts, import and failure audit succeeded with zero failed records. The experiment did not unlock. The repository landed in the spike organization with Public visibility.

One disposable non-admin account with one token was a member of that organization, and the organization's base permission was Read, so the lock was the only expected denial. A control read of an ordinary public repository returned 200 for that account. No instance setting changed. Token, GUID, repository ID and tenant name stayed in private scratch.

### Results while locked

| Request | Site admin | Non-admin member | Anonymous |
| --- | ---: | ---: | ---: |
| REST repository by name | 200 | 200 | 401 |
| REST repository by numeric ID | 200 | 200 | 401 |
| REST commits | not run | 200 | not run |
| Git `info/refs` upload-pack | 403 | 403 | 401 |
| Web repository page | not run | not run | 302 to login |

Git answered 403 for everyone, including the site administrator, with a message that the repository is disabled. REST returned the repository record as `public`, with the non-admin account holding pull permission, and served its commits and branches. A 250 ms Git poll during the update attempts never saw a success.

A site-admin REST update to `private`, by name, by numeric ID and as `{"private": true}`, returned **403 "Repository has been locked for migration."** The same lock message came back for `internal`. Readback by name and by ID, three times two seconds apart, stayed `public` and `private: false`. The organization's private listing did not include the repository.

### Anonymous access is inferred

Private mode was on for every anonymous request. An existing public repository also returned 401 to anonymous REST and Git and a login redirect on web. The anonymous column therefore shows private mode, not the lock. By inference only, anonymous access has fewer rights than the signed-in account, so the lock's Git denial would cover it. No public-mode observation was made.

### Not tested

Unlock behavior was not exercised, because a failed safety check must not unlock. GraphQL, administrative shell commands and archive rewrite were not tried. Whether a non-member account differs from a member on REST was not tested.

### Cleanup

The disposable account and token, the uploaded archive and the spike organization were removed, and authenticated reads of the account, the organization and the repository by ID returned 404. The GHES private repository noted under the earlier cleanup is a separate item.

## Forbidden manifest member probe

**Inconclusive:** this probe does not establish whether a forbidden member
causes the exporter to emit four repositories or whether an archive was made.

### GitLab

On 2026-12-08 UTC, a GitLab Self-Managed 19.6.1 development source had five
existing private projects in one namespace. An external non-admin had direct
Reporter access to four, with no direct membership on the fifth. Its personal
token had `read_api` and `read_repository` scopes. An administrator verified
the account was non-admin, and the token's user ID and username matched that
account. The token read the four projects with HTTP 200; the fifth returned
404 by both ID and path. An administrator had verified that all five existed.

The manifest listed all five projects. The local gl-exporter 1.7.17 image
(`sha256:d01daa964038`) ran with `--lock-projects=false --except hooks`.
Hooks were excluded because listing project webhooks requires Maintainer or
Owner, not Reporter. This is not the default full-model export. No source was
locked and no appliance was contacted.

The output monitor matched a possible authorization failure and attempted to
stop the container; the stop command returned nonzero. The detector also
matched the bare word `forbidden`, so the match does not prove an HTTP 403.
The output was not retained, and neither an exit code nor archive membership
was captured. No owned exporter container remained when checked afterward.
The result cannot distinguish a genuine permission failure from a detector
false positive, or establish whether the manifest was partially exported.

The exporter code also passes the source token as a query parameter on
attachment HEAD requests, where access logs could record it. An offline test
with a synthetic value confirmed the HTTP client's query encoding. Before
this run, the four readable projects' issues, merge requests, notes and
commit comments were checked for attachment references; none were found.
This is a precaution for these fixtures, not a guarantee for other sources.

### Bitbucket Data Center

The previous token-creation attempt returned HTTP 401. No scoped credential
was available, and this probe did not repeat that mechanism or contact the
Bitbucket source. Its forbidden-member behavior remains untested.

### Cleanup

The first GitLab account and token were removed after an identity-check
failure before export. A replacement was authorized and used for the run
above; the two accounts were never active together. Both tokens were revoked
and verified, both accounts were deleted, and their direct memberships were
absent on all five projects. A subsequent administrator search found no
remaining account or token records for either probe. Private scratch and the
exporter container were removed.
