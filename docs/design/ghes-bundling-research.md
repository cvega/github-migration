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
