# Changelog

All notable changes to this project are documented in this file.
Commit conventions follow [Conventional Commits](https://www.conventionalcommits.org).
## [1.0.0] - 2026-12-31

### ⚠️ Breaking changes

- Migration store v44 requires a fresh data directory.
- Migration store v44 requires a fresh data directory.
- Migration store v43 requires a fresh data directory.

* feat(ghes): let assigned operators unlock their verified imports

An authenticated operator can approve one unlock for the entire verified GHES import they started while they retain canMigrate access to every repository. Approval and dispatch recheck exact ownership and every current grant, including immediately before the durable unlock claim. Scoped evidence stays scoped. Existing administrator approval and one-time unlock behavior are preserved.

Production delta +73 lines (104 added and 31 removed, excluding tests and docs). No schema or route-matrix change. The existing verification dialog follows the Batch page, Failures and Assigned users sections of docs/design/ghes-grouped-imports.md on the design reference branch.

Verification passed across runs: 578 focused tests, 117 standard Playwright and 19 configured-target tests, and required architecture/build gates. Configured-target passed serially after a parallel sign-in timeout. Desktop and mobile captures are in /tmp/5n5x-verification-final. Builder: Codex gpt-6.2-sol (high).

Independent reviewer: Claude Sonnet 5.5 (high), exact head 6909415e, no findings. The reviewer reran 578 focused tests and architecture and docs checks and inspected desktop and mobile captures.
- Migration store v43 requires a fresh data directory.
- Migration store v42 requires a fresh data directory. Reconcile active or uncertain GHES work before switching stores.
- The dashboard requires a fresh migration store v41 data directory. Reconcile all existing active or uncertain GHES operations first, and keep the old store as history. Store replacement does not clear appliance holds.
- Profile v10 and migration v40 require a fresh data directory.
- Migration store v39 requires a fresh data directory.
- Profile store v9 requires a fresh data directory.

* fix(gitlab): keep visible project share increases as lower bounds

A successful list request cannot prove visibility of all invited groups. Keep the observed increases and distinguish an empty visible list from exact zero even for an administrator.
- Migration store version 38 requires a fresh data directory.
- Migrate store version 37 requires a fresh data directory.


### ⚙️ CI/CD

- **deps:** Bump softprops/action-gh-release (#455)
- **deps:** Bump softprops/action-gh-release (#445)

### 🐛 Bug Fixes

- **migrate:** Paginate repositories on the batch page
- **dashboard:** Keep status polling outside the SSR fetch wrapper
- **profile:** Refresh catalog and navigation counts live
- **profile:** Keep the header within the mobile viewport (#463)
- **ghes:** Verify organization owners in created team audits
- **mappings:** Replace the suggestion link wall with a scoped picker
- **profile:** Refresh operator profile results without a manual reload
- **ghes:** Retain verification hold when unlock cannot start
- **ghes:** Verify GitLab developer team permissions after import
- **ghes:** Settle cancellation without unnecessary queue holds
- **ghes:** Distinguish a busy prepare from an uncertain import
- **ghes:** Release the appliance slot after a permission audit stop
- **ci:** Update analyzer SQLite pin and support Docker Hub login (#438)
- **gitlab:** Verify effective GHES roles before unlock (#437)
- **gitlab:** Bind observed project roles to GHES admission (#436)
- **gitlab:** Check project share access before GHES launch (#435)
- **gitlab:** Detect project group share permissions before GHES import (#434)
- **mappings:** Show administrator guidance only for blockers (#430)
- **mappings:** Group team mappings by destination organization (#426)
- **ghes:** Count commits when pagination points past the last page (#423)cx
- **ghes:** Verify imported team URLs and read permissions (#424)
- **ghes:** Release queue capacity at known inactive review stops (#422)
- **migrate:** Catch GHES visibility mismatches in dry runs (#417)
- **migrate:** Default the wizard to batch selection (#409)
- **migrate:** Show destination authentication failures on the route step (#395)
- **migrate:** Show all configured destinations in the admin route picker (#394)
- **release:** Attach changelog before publication (#393)

### 📚 Documentation

- **migrate:** Clarify dry run and source handling (#416)

### 📦 Build & Tooling

- **deps-dev:** Update the compatible JS dependency batch
- **deps:** Upgrade Bun to 1.5.0
- **deps:** Bump ssh2 from 1.17.0 to 2.0.0 (#458)
- **deps-dev:** Bump the js-minor-patch group with 6 updates (#446)
- **deps-dev:** Bump devalue from 5.9.4 to 6.0.4 (#419)
- **deps-dev:** Bump the js-minor-patch group across 1 directory with 8 updates (#425)

### 🚀 Features

- **ghes:** Review GitLab archive identities during dry run
- **ghes:** Collect destination counts in the background
- **migrate:** Focus the batch page on one import
- **ghes:** Let assigned operators unlock their verified imports
- **ghes:** Hold destination repositories for verification
- **ghes:** Acknowledge a released ungrouped import in a serialized batch
- **ghes:** Acknowledge a released shared import
- **ghes:** Recover queue capacity after dashboard disconnects
- **migrate:** Show why an appliance queue is waiting
- **mappings:** Review retained archive identities on owned import cards (#433)
- **mappings:** Bind operator approvals to the retained GHES archive (#432)
- **mappings:** Let assigned users resolve mappings in their migration scope (#431)
- **mappings:** Let assigned users resolve mappings in their migration scope (#429)
- **mappings:** Bind assigned person approvals to one migration selection (#428)
- **migrate:** Connect dry run to batch readiness (#415)
- **migrate:** Launch ready repositories from dry-run results (#414)
- **migrate:** Show API dry-run results on batch pages (#413)
- **migrate:** Persist scoped batch dry-run results (#412)
- **migrate:** Expose scoped per-repository dry-run readiness (#411)
- **migrate:** Check repository access and GHES destination names (#410)
- **migrate:** Connect the assigned batch wizard (#408)
- **migrate:** Authorize batches across owned assignments (#407)
- **migrate:** Authorize batches across owned assignments (#406)
- **migrate:** Preview assigned repository batches (#405)
- **migrate:** Bind readiness evidence to selected profile runs (#404)
- **migrate:** Authorize batches across owned assignments (#403)
- **migrate:** Restart owned imports without missing repositories (#402)
- **migrate:** Allow assigned owners to restart whole imports (#401)
- **migrate:** Allow assigned owners to cancel whole imports (#400)
- **migrate:** Authorize batches across owned assignments (#399)
- **migrate:** Authorize batches across owned assignments (#398)
- **migrate:** Resolve repository selections across owned assignments (#397)
- **migrate:** Compact administrator repository controls (#396)
## [0.6.0] - 2026-12-11

### ⚠️ Breaking changes

- Migrate store v32 requires a fresh data directory for the new policy decision snapshot in persisted request options.
- Profile store v8 requires a fresh data directory and fresh profiles. Version 7 could discard an earlier active sighting and retain only a later left sighting, so its stored evidence cannot establish inactivity safely.


### ♻️ Refactoring

- **migrate:** Share batch request normalization (#357)

### ⚙️ CI/CD

- Build container images daily (#361)

### 🐛 Bug Fixes

- **ghes:** Handle unverifiable departed team members (#391)
- **exporters:** Give archive token scans a size-scaled deadline (#384)
- **exporters:** Keep source tokens out of archives and stored output (#383)
- **ghes:** Restore recorded Bitbucket team grants after unlock (#382)
- **ghes:** Record missing Bitbucket team grants before upload (#381)
- **profile:** Retain Bitbucket DC team repository grants (#380)
- **ghes:** Create teams by leaving them unmapped (#374)
- **ghes:** Audit mappings before import (#373)
- **ghes:** Map people only to existing accounts (#372)
- **ghes:** Stop on team name collisions in an import (#371)
- **ghes:** Suspend kept-separate users before unlock (#370)
- **ghes:** Send explicit decisions for every archived identity (#363)
- **docker:** Update the analyzer's sqlite pin (#360)
- **ghes:** Explain why later imports wait (#359)
- **ghes:** Recover interrupted shared imports atomically (#355)
- **ghes:** Allow safe restart after confirmed pre-upload failure (#354)
- **ghes:** Refuse archives without an owning organization (#340)
- **ghes:** Check appliance capacity before archive upload (#339)
- **ghes:** Refuse imports that would land more open than chosen (#338)
- **exporters:** Stage clones on disk and preflight archive capacity (#337)

### 📚 Documentation

- **agents:** Document shared setup and estimate gates (#378)
- **agents:** Move coordinator and reviewer procedure into skills (#376)
- **skills:** Unify project skill discovery (#375)

### 🚀 Features

- **mappings:** Group and approve GHES suggestions (#390)
- **ghes:** Enforce inactive-person mapping policy at readiness and launch
- **ghes:** Classify selected people before mapping
- **setup:** Configure people who left per GHES target (#387)
- **ghes:** Suggest matches across all target accounts (#386)
- **profile:** Retain source person activity state (#385)
- **ghes:** Require mapping decisions before GitLab launch (#369)
- **mappings:** Allow creating teams on GHES (#368)
- **ghes:** Keep standalone exports awaiting identity decisions (#367)
- **profile:** Collect exporter commit-comment authors (#366)
- **ghes:** Keep grouped exports awaiting identity decisions (#365)
- **profile:** Collect Bitbucket DC identities for GHES mappings (#364)
- **profile:** Collect GitLab identities for GHES mappings (#362)
- **migrate:** Preview grouped imports and save the grouping choice (#358)
- **ghes:** Enable shared import dispatch for administrators (#356)
- **ghes:** Execute shared imports behind existing dispatch (#353)
- **migrate:** Show grouped restart and cancel controls (#352)
- **ghes:** Handle whole-import cancel and restart actions (#351)
- **ghes:** Persist grouped archive check failures (#350)
- **ghes:** Continue shared imports after mapping review (#349)
- **ghes:** Persist mapping review for shared imports (#348)
- **ghes:** Persist grouped import membership and claims (#347)
- **migrate:** Render grouped import cards and failure states (#346)
- **ghes:** Validate grouped archive membership (#345)
- **exporters:** Stage grouped repository manifests (#344)
- **migrate:** Let administrators choose batch repositories by project (#342)
- **ghes:** Persist the batch grouping choice (#343)
- **ghes:** Pack batch repositories by profiled size (#341)

### 🧹 Chores

- **agents:** Configure project setup and edit hooks (#377)
## [0.5.0] - 2026-12-07

### ⚠️ Breaking changes

- Target authentication must be configured on the server. The migration store uses schema version 19 and requires a fresh pre-1.0 data directory.
- Configure credentials for each GitHub source connection. Migration requests reject sourceToken and sourceApp, and startup rejects the removed credential override and source URL allowlist settings.
- Migration store version 18 requires a fresh data directory.
- The migration store now requires schema version 17. Start with a fresh data directory.
- Profile store version 5 requires a fresh data directory.
- Move hosted source settings into the vendor CLOUD_SOURCE block. GitHub Enterprise Server needs an explicit source URL. Remove BITBUCKET_SOURCE_EDITION and move Bitbucket Cloud workspace, username, token and expiry into BITBUCKET_CLOUD_SOURCE settings.
- Rename these environment settings before starting the dashboard or analyzer.
GH_SOURCE_API_URL -> GITHUB_SOURCE_URL
GH_SOURCE_PAT -> GITHUB_SOURCE_TOKEN
GH_SOURCE_ORG -> GITHUB_SOURCE_ORGS
GH_SOURCE_APP_ID -> GITHUB_SOURCE_APP_ID
GH_SOURCE_APP_INSTALLATION_ID -> GITHUB_SOURCE_APP_INSTALLATION_ID
GH_SOURCE_APP_PRIVATE_KEY -> GITHUB_SOURCE_APP_PRIVATE_KEY
GH_TARGET_PAT -> GHEC_TARGET_TOKEN
GH_TARGET_ORG -> GHEC_TARGET_ORGS
GH_TARGET_APP_ID -> GHEC_TARGET_APP_ID
GH_TARGET_APP_INSTALLATION_ID -> GHEC_TARGET_APP_INSTALLATION_ID
GH_TARGET_APP_PRIVATE_KEY -> GHEC_TARGET_APP_PRIVATE_KEY
GH_ALLOW_CREDENTIAL_OVERRIDE -> GITHUB_ALLOW_CREDENTIAL_OVERRIDE
GH_ALLOW_INSECURE_SOURCE_TLS -> GITHUB_SOURCE_INSECURE_TLS_URLS
GH_ALLOWED_SOURCE_API_URLS -> GITHUB_SOURCE_ALLOWED_URLS
GITLAB_SOURCE_API_URL -> GITLAB_SOURCE_URL
GITLAB_SOURCE_PAT -> GITLAB_SOURCE_TOKEN
GITLAB_SOURCE_NAMESPACE -> GITLAB_SOURCE_GROUPS
BITBUCKET_SERVER_URL -> BITBUCKET_SOURCE_URL
BITBUCKET_SERVER_USERNAME -> BITBUCKET_SOURCE_USERNAME
BITBUCKET_SERVER_PASSWORD -> BITBUCKET_SOURCE_TOKEN
BITBUCKET_SERVER_PROJECT_KEYS -> BITBUCKET_SOURCE_PROJECTS
BITBUCKET_SERVER_ALLOW_INSECURE_HTTP -> BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP
BITBUCKET_SERVER_MAX_ARCHIVE_BYTES -> BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES
BITBUCKET_SERVER_SSH_HOST -> BITBUCKET_SOURCE_SSH_HOST
BITBUCKET_SERVER_SSH_PORT -> BITBUCKET_SOURCE_SSH_PORT
BITBUCKET_SERVER_SSH_USERNAME -> BITBUCKET_SOURCE_SSH_USERNAME
BITBUCKET_SERVER_SSH_PRIVATE_KEY -> BITBUCKET_SOURCE_SSH_PRIVATE_KEY
BITBUCKET_SERVER_SSH_HOST_KEY_SHA256 -> BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256
BITBUCKET_SERVER_SHARED_HOME -> BITBUCKET_SOURCE_SHARED_HOME
BITBUCKET_CLOUD_EMAIL -> BITBUCKET_SOURCE_USERNAME
BITBUCKET_CLOUD_API_TOKEN -> BITBUCKET_SOURCE_TOKEN
BITBUCKET_CLOUD_WORKSPACE -> BITBUCKET_SOURCE_WORKSPACE
BITBUCKET_CLOUD_TOKEN_EXPIRES_AT -> BITBUCKET_SOURCE_TOKEN_EXPIRES_AT
GHES_TARGET_API_URL -> GHES_TARGET_URL
GHES_TARGET_ADMIN_USERNAME -> GHES_TARGET_USERNAME
GHES_TARGET_ADMIN_PAT -> GHES_TARGET_TOKEN
GHES_TARGET_ORG -> GHES_TARGET_ORGS
GHES_EXPORT_TIMEOUT_MS -> GHES_TARGET_EXPORT_TIMEOUT_MS
GHES_SSH_COMMAND_TIMEOUT_MS -> GHES_TARGET_SSH_TIMEOUT_MS
GL_EXPORTER_IMAGE -> GITLAB_EXPORTER_IMAGE
GL_EXPORTER_BUILD_CONTEXT -> GITLAB_EXPORTER_BUILD_CONTEXT
BBS_EXPORTER_IMAGE -> BITBUCKET_EXPORTER_IMAGE
BBS_EXPORTER_BUILD_CONTEXT -> BITBUCKET_EXPORTER_BUILD_CONTEXT
- GHES mappings and profiled identities use configured source and name keys. Start with a fresh data directory and recreate GHES mapping CSV files using the new headers.
- scope user decisions per GHES instance and add CSV round-trip (#239)
- Start with a fresh data directory; profile runs from earlier builds are not upgraded.


### ♻️ Refactoring

- **target:** Remove per-request target credentials (#316)
- **github:** Remove per-request source credential override (#312)
- **profile:** Use cutover checks, membership panel and people card (#303)
- **migrate:** Name modules for what they hold (#228)
- Bring the eight exception functions under the bar (#227)
- **profile:** Split long profile collection and analysis functions (#224)
- **migrate:** Split migration statistics into one function per statistic (#223)
- **db:** Parse database rows with schemas instead of casts (#222)
- **ui:** Move migration page and wizard logic into tested controllers (#220)
- **migrate:** Share the native-to-GHEC flow and split long executor steps (#221)
- **core:** Split the request handler, credential scope and dashboard startup into named steps (#219)
- **gitlab:** Share collector failure handling across profile metrics (#218)
- **migrate:** Split run lifecycle closures into named steps (#217)
- **routes:** Routes call application services only (#209)
- **source:** Keep provider rules in the provider adapters (#190)
- **config:** Read every setting once in a typed config module (#189)
- **migrate:** Split the GHES import sequence into checkpointed phases (#188)
- **source:** Share one HTTP core across the GitHub, GitLab and Bitbucket clients (#187)
- **profile:** Remove duplicate modules and copied types (#186)
- **gitlab:** Load profile metrics from one module per metric (#159)
- **gitlab:** Register profile metrics in one place with a per-profile API budget (#151)

### ⚙️ CI/CD

- **labels:** Distinct colors and operator-action labels (#331)
- **deps:** Bump softprops/action-gh-release (#328)
- **deps:** Bump actions/github-script from 8.0.0 to 9.0.0 (#287)
- Stop description edits from blocking required checks (#285)
- Publish a coverage badge from main (#277)
- **mutation:** Run only changed mutation lanes on pull requests (#232)
- **quality:** Check function limits across all of src by default (#226)
- **quality:** Enforce the code-quality bar and re-run the review (#214)
- **github:** Label pull requests by type, area, risk, size and agent (#173)
- **deps:** Bump actions/upload-artifact from 4.6.2 to 7.0.2 (#171)
- **deps:** Bump actions/cache from 5.1.0 to 6.1.0 (#170)
- **deps:** Bump actions/checkout from 6.1.0 to 7.0.1 (#169)
- **deps:** Bump the actions-minor-patch group with 6 updates (#168)

### ⚡ Performance

- **mappings:** Bound GHEC reclaim status refresh calls (#270)
- **gitlab:** Bound membership collection and summary size (#183)

### 🎨 Styling

- **mappings:** Mapping panel revision 2 (#266)

### 🐛 Bug Fixes

- **users:** Explain why a source has no grant destinations (#334)
- **deps:** Bump cross-spawn to 7.1.2 and ssh2-sftp-client to 13 (#329)
- **github:** Quieter, cheaper GitHub profiling probes (#324)
- **setup:** Show only connected sources (#325)
- **mappings:** Resolve GHES mapping sources by connection (#323)
- **mappings:** Resolve the reclaim source by connection (#321)
- **mappings:** Label imported mannequin mapping origins by provider (#315)
- **mappings:** Prevent duplicate approvals for one target mannequin (#311)
- **setup:** Label routes by source connection (#310)
- **setup:** Key migration capabilities by source edition
- **profile:** Consistent Bitbucket Data Center naming in New profile (#304)
- **profile:** Show the discovery failure reason instead of the HTTP status (#302)
- **config:** Refuse to start when renamed settings are still set (#301)
- **bitbucket:** Count commits on single-page and empty repositories (#297)
- **bitbucket:** Require a password credential for Data Center profiling (#296)
- **bitbucket:** Count empty and single-page repositories instead of marking commits malformed (#295)
- **mapping:** Keep the Bitbucket Cloud identity picker without a configured workspace (#292)
- **target:** Skip organization discovery during profile analysis polling (#293)
- **analysis:** Trust the configured source CA for repository clones (#288)
- **ci:** Restore required checks after source CA change (#284)
- **exporters:** Exporter containers resolve the source host the way the dashboard does (#282)
- **mappings:** Remove legacy invitation controls (#271)
- **profile:** Bound Bitbucket Cloud identity requests per workspace run (#269)
- **mappings:** Align the mapping panel controls (#263)
- **mappings:** Default blank draft decisions to map (#260)
- **ghes:** Use mappings entered before launch (#247)
- **ghes:** Recognize valid top-level GitLab files identity paths (#243)
- **ghes:** Align Mappings CSV export and import limits (#244)
- **ghes:** Redact parameters from recognized Bitbucket identity labels (#241)
- **ghes:** Redact unrecognized identity URL paths (#240)
- **http:** Accept token-form multipart field names (#237)
- **ghes:** Name identity-decision stops instead of requiring review (#236)
- **ci:** Select mutation lanes when the shared tsconfig changes (#233)
- **migrate:** Guard restart after an uncertain migration-source write (#216)
- **migrate:** Treat interrupted remote writes as possible remote work (#212)
- **config:** Read and parse settings once per config instance (#194)
- **docs:** Require the migration retention configuration example (#195)
- **ci:** Detect multiline imports of process env (#193)
- **ci:** Detect multiline provider comparisons (#192)
- **migrate:** Align queue serialization with provider rules (#191)
- **gitlab:** Preserve exact membership counts at a headerless page boundary (#184)
- **dev:** Stop Vite restarting on .env changes and locking out the data directory (#181)
- **profile:** Bound target-name payloads and refine discovery wording (#179)
- **gitlab:** Harden pagination evidence and observation types (#177)
- **ci:** Cover PR retargets and label reconciliation (#176)
- **profile:** Keep default target names stable beyond the planning catalog cap (#157)
- **gates:** Isolate test runs from local dotenv (#155)
- **gitlab:** Refine project statistics diagnostics and storage presentation (#149)
- **core:** Make concurrent fresh-store initialization reliable (#156)
- **profile:** Stabilize generated target names across plan selections (#150)
- **profile:** Give nested GitLab projects unique default target names (#147)
- **gitlab:** Count empty tag and release lists as zero (#143)
- **gitlab:** Explain malformed tag and release counts (#139)
- **profile:** Accept every stored unavailable reason in inventory summaries (#140)
- **setup:** Report why a migration route is blocked (#137)
- **profile:** Explain empty or failed enterprise discovery (#138)
- **dev:** Load .env explicitly in the dev script (#136)
- **auth:** Warn about open mode accurately (#135)
- **deploy:** Use one default Bitbucket exporter image name (#134)

### 📌 Other

- Feat(ghes): collect source users and groups for review (#250)

### 📚 Documentation

- **agents:** Consolidate development and Beads guidance (#322)
- **agents:** Design references and screenshot fallback (#313)
- **config:** Reorganize .env.example by uniform layout
- Rewrite README, add MIT license (#278)
- Refresh operator guides (#276)
- Streamline contributor guidance (#275)
- Refresh technical references (#274)
- Consolidate fixture notes (#273)
- Retire obsolete designs (#272)
- **mappings:** Document the source-name CSV format (#268)
- **ghes:** Describe the built mapping flow, drop the preflight design (#252)
- **agents:** State the app's scope and make proportion part of the bar (#251)
- **ghes:** Rewrite the name-conflict spec to the simple design (#246)
- **ghes:** Explain what mappings attribute and how commits link (#242)
- **ghes:** Specify identity and team conflict decisions (#235)
- **agents:** Record the OrcaCompass worker loop (#234)
- **migrate:** Add a run lifecycle state diagram (#225)
- **agents:** Add a code map and update review and concurrency rules (#213)
- Distinguish migration route evidence levels (#204)
- Document the migration route matrix (#197)
- Design source connections across provider editions (#196)
- Clarify dotenv overrides and exporter naming (#178)
- **gitlab:** Audit which GitLab data the profile collects (#148)
- **agents:** Clarify model records and third-family review guidance (#145)
- **agents:** Cover third-family reviewers and attribution trailers (#144)
- **config:** Document local dev against containerized sources (#141)
- **agents:** Route builders by risk, critical path and usage (#142)
- **agents:** Tighten sensitive paths and review bar (#133)
- **agents:** Consolidate agent rules and remove pre-1.0 contradictions (#132)

### 📦 Build & Tooling

- **deps-dev:** Bump the js-minor-patch group across 1 directory with 7 updates (#330)
- **deps-dev:** Bump the js-minor-patch group with 3 updates (#286)
- **deps:** Bump the js-minor-patch group across 1 directory with 12 updates (#172)
- **deps:** Bump oven/bun (#167)
- **deps:** Align Bun runtime and Docker images at 1.4.5

### 🚀 Features

- **migrate:** Show only allowed visibilities to users (#333)
- **setup:** Allowed repository visibility per target (#332)
- **setup:** Target organizations live in Setup (#320)
- **profile:** Every scope by edition, with logos in the source picker (#318)
- **setup:** Show sources and targets by edition (#317)
- **ui:** Choose a source by edition (#314)
- **source:** Resolve connections for migrations
- **source:** Resolve connections for migrations
- **mappings:** Key identity mappings by source origin (#308)
- **source:** Resolve connections for discovery and profiling (#307)
- **config:** Edition-scoped source settings (#306)
- **profile:** Before cutover and people card on Bitbucket profiles (#305)
- **profile:** People to map card (#298)
- **profile:** Membership by scope panel (#300)
- **profile:** Derive before-cutover checks (#299)
- **target:** Discover target organizations when none are configured (#291)
- **scope:** Empty source scope lists mean everything the credential can reach (#290)
- **config:** Uniform setting names (#289)
- **exporters:** Trust a configured CA bundle for sources (#283)
- **home:** Profile, map, migrate on the home page (#281)
- **mappings:** Reclaim mannequins with the mapping panel for GHEC (#265)
- **mappings:** Find Bitbucket Cloud people by name (#264)
- **mappings:** Add mapping panel for GHES (#261)
- **mappings:** Map by source, username and group name (#259)
- **mappings:** Export people to map for a GHES destination (#257)
- **profile:** Collect people from Bitbucket (#256)
- **profile:** Collect people from GitLab (#255)
- **profile:** Record people per repository (#254)
- **ghes:** Collect source users and groups for review (#248)
- **ghes:** Scope user decisions per GHES instance and add CSV round-trip (#239)
- **ghes:** Add keep separate decisions (#238)
- **migrate:** Support Bitbucket Cloud to GHES (#215)
- **migrate:** Support Bitbucket Cloud to GHEC (#210)
- **migrate:** Validate and enable GitLab to GHES (#211)
- **gitlab:** Add shared GitLab.com source edition support (#206)
- **bitbucket:** Add shared Bitbucket Cloud workspace support (#205)
- **migrate:** Add GitHub.com to GHEC migration contract coverage (#203)
- **migrate:** Add self-managed GitLab to GHEC migration contract coverage (#200)
- **source:** Model editions in the provider adapters (#199)
- **errors:** Give every user-facing failure a named cause (#185)
- **gitlab:** Count deploy keys and flag write access (#165)
- **gitlab:** Count container repositories and tags before cutover (#166)
- **gitlab:** Inventory package versions by ecosystem (#164)
- **gitlab:** Inventory enabled push and pull mirrors (#163)
- **gitlab:** Summarize direct and effective member counts (#162)
- **gitlab:** Count CI/CD variable entries without retaining secrets (#161)
- **gitlab:** Flag required merge request approval policies (#160)
- **gitlab:** Inventory project and group webhook dependencies (#154)
- **gitlab:** Surface protected branch and tag rules for cutover (#153)
- **gitlab:** Detect CI configuration that needs conversion (#152)
- **gitlab:** Collect project statistics from the project endpoint (#146)

### 🧪 Testing

- **source:** Raise domain mutation coverage (#231)
- **core:** Raise capabilities mutation coverage (#230)
- **source:** Raise provider-config mutation coverage (#229)
- **gitlab:** Add GitLab.com to GHEC contract coverage (#208)
- **providers:** Record live provider responses as sanitized replay fixtures (#207)
- **migrate:** Characterize the GHES to GHEC archive contract (#202)
- **migrate:** Cover synthetic Bitbucket to GHEC handoff (#201)
- **migrate:** Cover the Bitbucket Data Center to GHES import contract (#198)
- **gitlab:** Tighten metric test evidence (#180)
- **auth:** Assert open-mode warning text (#175)
- **gates:** Extend dotenv isolation coverage and update command guidance (#158)

### 🧹 Chores

- Remove legacy and compatibility code (#319)
- **deps:** Move @primer/primitives to dev, tighten overrides (#280)
- **deps:** Drop simple-icons and @octokit/graphql (#279)
- **docs:** Remove committed screenshots (#267)
- **deps:** Override cross-spawn to 7.1.0 (#262)
- Keep issue IDs out of source and guidance (#253)
- **deploy:** Follow up on exporter overlay tag behavior (#182)
## [0.4.0] - 2026-11-28

### ⚠️ Breaking changes

- Requires a fresh data directory; databases from 0.3.x and earlier are not upgraded. Back up any data you need before upgrading. GL_EXPORTER_RUNTIME and GL_EXPORTER_ARCHIVE_VOLUME are removed; use EXPORTER_RUNTIME and EXPORTER_ARCHIVE_VOLUME.
- Start with a fresh data directory when deploying this release.


### ♻️ Refactoring

- **core:** Unify schema baselines and drop pre-1.0 compatibility helpers (#131)
- **migrate:** Drop legacy stored-data readers (#129)
- **profile:** Drop legacy stored-data readers (#128)
- **migrate:** Replace schema upgrades with current DDL (#126)
- **profile:** Replace schema upgrades with current DDL (#125)
- **auth:** Create current auth schema directly (#124)
- **config:** Drop deprecated environment aliases (#127)

### ⚙️ CI/CD

- Fast path for docs-only pull requests (#109)
- Make workflow and job names descriptive (#105)
- Derive repository checks from gate manifest (#103)
- Skip redundant runs and cache dependencies (#98)

### 🐛 Bug Fixes

- **ghes:** Allow attestation for legacy failed imports (#121)
- **profile:** Show incomplete readiness evidence (#114)
- **gitlab:** Reconcile pagination evidence during full collection (#117)
- **profile:** Reject contradictory GitHub organization pagination counts (#118)
- **ghes:** Stop restarts of a confirmed-inactive import from returning to reconciliation_required (#119)
- **migrate:** Validate and bound failure log entries before persisting them (#110)
- **gitlab:** Apply rate-limit reset only to throttled retries (#115)
- **bitbucket:** Validate first-page commit count evidence (gh-migrate-dashboard-mb1) (#112)
- **auth:** Bind sign-in completion to current password state (#113)
- **profile:** Drain GitHub sibling reads before releasing the profile lane (#111)
- **migrate:** Avoid replaying migration-source creation (#95)
- **ghes:** Add an exporter wait deadline and free unstarted slots (#94)
- **core:** Count github retry attempts at the transport boundary (#93)
- **source:** Drain enrichment workers before settling a failed profile (#92)
- **auth:** Bound and normalize sign-in usernames (#91)
- **core:** Close event streams when the viewing session ends (#90)
- **migrate:** Release claimed migrations when launch fails (#89)
- **profile:** Bound GitHub requests and propagate cancellation (#87)
- **bitbucket:** Retry interrupted read bodies within the retry budget (#86)
- **bitbucket:** Validate commit-page completeness before exact counts (#85)
- **core:** Fail closed on unparseable credential-scope paths (#84)
- **migrate:** Stop persisting and logging raw provider error text (#82)
- **profile:** Preserve unknown GitHub organization resource counts (#80)
- **gitlab:** Require consistent pagination evidence for counts (#79)
- **migrate:** Keep the target token off redirected log fetches (#78)
- **source:** Honor provider cooldowns in gitlab and bitbucket reads (#77)
- **auth:** Throttle sign-in attempts atomically (#76)
- **ops:** Honor PORT in dashboard health check (#75)
- **profile:** Protect active analysis from retention pruning (#74)
- **migrate:** Keep checkpointed work recoverable without an executor (#73)
- **ghes:** Hold the ghes slot while an earlier import is ambiguous (#71)
- **profile:** Serialize schema upgrades across dashboard and analyzer (#70)
- **profile:** Keep capped readiness scans as partial evidence (#72)

### 📚 Documentation

- **agents:** Define pre-1.0 compatibility policy (#123)
- **agents:** Document local Qwen, OrcaCompass and Beads workflow (#122)
- **agents:** Close every issue a PR implements and check for stale entries (#120)
- **agents:** Route cross-reviews by area and retry mechanical failures (#116)
- **agents:** Require sibling-path checks and failing tests for review fixes (#108)
- **agents:** Run the coordinator from the main checkout (#107)
- Add guidelines for parallel Orca workers in AGENTS.md
- Add branch rules for Orca workers to AGENTS.md

### 🚀 Features

- **migrate:** Gate noSslVerify behind admin policy and audit its use (#97)
- **auth:** Audit repository-analysis actions and admin password resets (#96)
- **ops:** Add an independent analyzer liveness check (#81)
- Enhance provider contract verification and add Bitbucket/GitLab Compose configurations
- Implement GitLab exporter and build helper for local releases

### 🧪 Testing

- **core:** Require explicit operator classification for every route (#88)
- **e2e:** Make Playwright port configurable (#69)
## [0.3.0] - 2026-11-24


### ♻️ Refactoring

- Update setup page layout and styles for improved readability and usability
- Enhance MigrationProgress component with new view options and improve layout consistency
- Rename completed to finished in migration overview and update related logic
- Enhance profile components for improved layout, styling, and functionality
- Improve ProfileProgress and Plan components for better heading management and layout consistency
- Enhance layout and styling consistency across profile components
- Update profile components for improved layout and styling consistency
- Remove Makefile and update Playwright config for CI compatibility
- Update linter rules, enhance search form structure, and improve styleguide semantics
- Update scripts and workflows to use new Bun command structure
- Clean up database files and improve migration error handling
- Remove unused font-face declarations and preload links for Mona Sans
- Rename assessment to profile throughout the application

### ⚙️ CI/CD

- **deps:** Bump actions/checkout from 6 to 7
- Rename the Verify workflow to Gates

### ⚡ Performance

- **gates:** Run the gate suite concurrently (~21.5s -> ~8s)

### 🐛 Bug Fixes

- Separate assigned destinations from plan actions
- Support hashed adapter handler in postbuild patch
- Harden production runtime and upgrade SvelteKit

### 📌 Other

- Group target organizations by GitHub connection
- Group operator access by source and destination

### 📚 Documentation

- Update README to clarify migration toolkit purpose and structure
- Lead the README with migration routes and a one-repository pilot
- Build bbs-exporter directly from a supplied folder
- Build the Bitbucket exporter from the supplied release tarball
- Guide the first Bitbucket Data Center to GHES deployment
- Add status/quality badges and tidy README header
- Restyle README header and add architecture diagrams
- Refresh screenshots and document enterprise profiling

### 📦 Build & Tooling

- **deps:** Bump the js-minor-patch group across 1 directory with 11 updates
- **deps-dev:** Bump the js-minor-patch group across 1 directory with 8 updates

### 🚀 Features

- Map provider source inventories to a managed target list
- Assign and select exact operator migration routes
- Enhance mannequin mapping UI with improved interactivity and validation
- Implement self-service job management and profile handling
- Implement CompactButton component and update migration UI interactions
- **profile:** Add profile discovery and management features
- **migrate:** Enhance migration progress display and event handling
- Implement identity mapping functionality with tests
- Update dependencies and improve code formatting across multiple files
- **seed:** Generate Profile workspace data alongside migrations
- Add Prometheus metrics endpoint with token authentication and update documentation
- Enhance migration statistics UI with improved iconography and styling
- Enhance statistics filters with improved labels and responsive design
- Add 'dashboard' target to Docker build in workflows and update documentation
- Implement mannequin management features including listing, inviting, and pagination
- Implement repository analysis functionality
- Introduce credential scope validation and source runtime management
- Add password change functionality for users

### 🧹 Chores

- **jscpd:** Report repo-relative paths instead of absolute
- **jscpd:** Drop invalid $schema, silence promo tips
- **jscpd:** Consolidate ignore patterns in jscpd configuration
- **dup:** Exclude all test code from jscpd, not just *.test.ts
- Reorganize .gitignore for better clarity and structure
- Update Bun version to 1.4.4 across documentation and scripts
- Add .visual-data to .gitignore
- **deps:** Update dependencies to latest versions
- Remove obsolete plans and documentation files
- Update dependencies in package.json
- Update Bun version to 1.4.0 across documentation and configuration files
## [0.2.0] - 2026-06-18


### ♻️ Refactoring

- **profile:** Share SSE events route via createRunEventsRoute
- **api:** Share body-validation, pagination, and error helpers
- **migrate:** Share monitor-settle logic between pipeline and resume
- **profile:** Extract RunStateBadge and RunControls components
- **profile:** Compute org composition server-side for paginated detail
- **profile:** Merge org rulesets into the resources-to-recreate box
- **profile:** Dedup summary tiles, add org composition (stale/empty/archived %)
- **profile:** Count commits via REST Link header, not a graph walk

### ⚡ Performance

- **profile:** Read Pages from discovery, drop the per-repo /pages probe

### 🎨 Styling

- **profile:** Redesign the always-lost panel as a card grid
- **profile:** Refine the rate-limit pill and header spacing

### 🐛 Bug Fixes

- **tooling:** Correct jscpd ignore key so test files are excluded
- **profile:** Keep repo totals correct across a resume
- **profile:** Persist the profiled count live so it isn't stuck at 0
- **profile:** Skip orgs that forbid the token during enterprise enumeration
- **profile:** Align the start button with the input on the enterprise form
- **profile:** Build enterprise index after adding its column
- **profile:** Keep repo chips on one line (no mid-label wrap)
- **profile:** Clean repo table — drop owner prefix, fix metadata separators

### 🚀 Features

- **profile:** Implement server-side pagination to reduce API payload size
- **profile:** Surface enterprise orgs inaccessible to the token
- **profile:** Add pause and resume controls for enterprise profiles
- **profile:** Add pause and resume controls for org profiling runs
- **profile:** Resume interrupted enterprise profiles on restart
- **profile:** Resume interrupted org profiles on restart
- **profile:** Make runProfile resumable, skipping finished repos
- **profile:** Add search, pagination, and rate-limit pill to enterprise page
- **profile:** Stream live enterprise progress over SSE
- **profile:** Enterprise UI — scope toggle, detail page, feed
- **profile:** Start enterprise profiles via the service and API
- **profile:** Orchestrate per-org child runs for an enterprise
- **profile:** Enumerate an enterprise's organizations
- **profile:** Persist enterprise runs and child org links
- **profile:** Label the live crawl phase in progress UI
- **profile:** Detect repo collaborators and tag protection
- **profile:** Gather org teams and GitHub App installs
- **profile:** Map the entirety of non-migrated data
- **profile:** Add Active % to the org composition row
- **profile:** Webhooks/Pages/code-scanning signals, API-call counting, risk ordering

### 🧪 Testing

- **profile:** Extract shared repo/signals factories

### 🧹 Chores

- **tooling:** Ratchet jscpd threshold 3% -> 1.5%
## [0.1.0] - 2026-06-15


### ♻️ Refactoring

- **profile:** Use the shared Pagination component for the repo list
- **profile:** List repos via REST, gather counts via batched GraphQL
- **profile:** Two-pass crawl — cheap counts first, verification later
- Replace GEI wording with "GitHub export"

### ⚡ Performance

- **profile:** Batch the cheap totalCount pass wide + add fork/ruleset signals
- **profile:** Fix GraphQL 502 timeouts by shrinking the augment query
- **profile:** Release-partition the augment pass + concurrent chunks

### 🐛 Bug Fixes

- **profile:** Make discovery 502-resilient and the repo list non-fatal
- **profile:** Cap augment repo-batch at 10-15 (FULL=10, LITE=15)
- **profile:** Survive GitHub GraphQL timeouts + add crawl observability
- **profile:** Scope repo rulesets to includeParents:false + handle null
- **csp:** Detect dev via argv so HMR websocket isn't blocked
- **ci:** Commit CHANGELOG.md on the first release

### 📚 Documentation

- Document the Profile API and correct the gate count
- **development:** Document the release:prep flow

### 📦 Build & Tooling

- **release:** Add git-cliff version-bump script

### 🚀 Features

- **profile:** Add client-side search and pagination to the repo list
- **profile:** Detect workflow run history (.github/workflows)
- **profile:** Gather org-level resources (secrets, runners, properties)
- **profile:** Gather org rulesets via REST
- **profile:** Detect oversized release assets (>10 GiB)
- **profile:** Migration summary + duration estimate
- **profile:** Drill into a repo for its individual counts
- **profile:** Add per-metric icons to the scale and summary tiles
- **profile:** Collect content counts, batch augment, size blockers

### 🧹 Chores

- **scripts:** Rename verify:json to gates and align gate file names
## [0.0.3] - 2026-06-14


### 🐛 Bug Fixes

- **docker:** Patch base image OpenSSL to clear the release scan
- **lint:** Scope Biome's Svelte-template a11y rules to off

### 📦 Build & Tooling

- **deps-dev:** Bump the js-minor-patch group with 5 updates
## [0.0.2] - 2026-06-14


### ♻️ Refactoring

- **server:** Extract GEI operations into migrate/github-ops
- **lib:** Group domain modules under lib/migrate and lib/profile
- **server:** Move the migration domain into server/migrate
- **server:** Move github, auth, and validate into core
- **server:** Split the database into core/db + per-domain stores
- **server:** Introduce server/core for shared leaf primitives
- **profile:** Rename "gap" to "consideration" across the registry, engine, and UI
- **routes:** Namespace the migration API under /api/migrate
- **routes:** Move the migration UI under /migrate
- **deadcode:** Remove unused exports flagged by knip
- **ui:** Extract shared CancelConfirmModal component
- **ui:** Extract shared RestartModal component
- **sse:** Extract rune-free reconnecting EventSource client
- **migration:** Extract startArchiveExports() helper
- **cleanup:** Single gate list + describeCleanupGates (for modal)
- **auth:** Rename auth mode 'pat' -> 'request-pat'
- **validation:** Remove dead hand-rolled validators
- **api:** Validate POST bodies with Zod schemas
- **dry:** Extract request base type, auth resolver, batch SQL; test pipeline finalize
- **dry:** Extract API request validators; tighten dup gate
- **dry:** Extract pagination param parser and SSE response factory
- **dry:** Extract shared UI helpers (timeAgo, state display, report)
- Share migration form state and modernize restart modals
- **github:** Dedupe throttle options, drop dead branch
- **ui:** Extract shared AuthModeFields component

### ⚙️ CI/CD

- Add Dependabot for deps, actions, and Docker
- Bump actions to Node 24 runtimes
- Surface failing test names in the coverage gate
- Remove ci.yml, superseded by the pr/main/verify workflows
- Split into PR / main / release workflows with a reusable gate
- Run the full verify suite in CI and release (gate parity)
- Enforce test, coverage, and audit gates on PRs

### 🎨 Styling

- **lint:** Enforce import organization in the verify gate
- **test:** Apply Biome formatting to github.test.ts
- Use yellow-400 for all yellow text to match pills

### 🐛 Bug Fixes

- **health:** Make /api/health a public liveness probe (fixes Docker healthcheck)
- **build:** Make the prepare script safe for production installs
- **test:** Make the store and credential suites order-independent
- Generate .svelte-kit before gates so CI passes on a clean checkout
- **test:** Spread real modules in mock.module to stop cross-file leaks
- Generate .svelte-kit before gates so CI passes on a clean checkout
- **scripts:** Typecheck scripts/ and fix the real errors it surfaced
- **github:** Fail closed on an unparseable GHES version (A06)
- **security:** Stop leaking raw error messages from API 500s (A02/A10)
- **dup:** Use jscpd v5 ignorePattern key so tests are actually excluded
- **test:** Make validateAuthAvailable tests hermetic
- **ui:** Center the restart modal for better alignment
- **cleanup:** Confirmation gate tracks live input, not a pre-fill
- **cleanup:** Center the cleanup modal
- **types:** Remove remaining non-null assertions via narrowing
- **types:** Remove non-null asserts, dead suppression, unchecked cast
- **stats:** Make Top Source Organizations bars meaningful
- **security:** Re-enable CSRF origin check; document ORIGIN for TLS proxies
- **github:** Enforce GHES >= 3.15 to match documented minimum + tests
- **upload:** URL-encode archive name in single-upload query string
- **security:** Enforce server-side session token expiry
- **seed:** Correct import paths after script moved into scripts/
- **auth:** Set session cookie secure flag based on HTTPS
- **ui:** Use client-side navigation for batch link

### 📚 Documentation

- Split the README into a docs/ directory + landing page
- **test:** Justify the FakeClient third-party-type casts
- De-market capabilities, expand SSE, document custom logo
- Bump coverage badge to 82%
- Refresh dashboard screenshots
- Document test workflow and fix env/ignore accuracy
- Trim duplicated compose YAML and condense API table
- Condense Project Structure tree in README

### 📦 Build & Tooling

- **verify:** Add a boundary check that enforces the server layering
- **verify:** Add verify:json — compact JSON gate summary for agents
- **make:** Sync Makefile with current gate suite
- **discovery:** Add madge (cycles gate) + stryker (mutation, opt-in)
- **deadcode:** Wire knip in as a permanent gate; resolve its findings
- Align Bun version and harden container
- **dry:** Tighten duplication threshold 3.5 → 3 (now at 2.64%)
- **dry:** Pin jscpd as devDependency so the dup gate is deterministic
- **dry:** Add jscpd duplication gate to verify
- Add full gate suite + bun test harness with characterization tests

### 🚀 Features

- **profile:** Recover interrupted profiling runs on startup
- **profile:** Add per-repo migration insights
- **profile:** Stream live run progress over SSE
- **profile:** Add the /profile workspace UI and API (slice 5)
- **profile:** Add the synchronous profile runner (slice 4a, orchestration)
- **profile:** Persist profiling runs and per-repo results (slice 4a, persistence)
- **profile:** Add the gap-analysis engine (Profiler slice 3)
- **profile:** Add per-repo GraphQL signal augmentation (Profiler crawl, slice 2)
- **profile:** Add org repository discovery (Profiler crawl, slice 1)
- **profile:** Add a workspace landing page at /
- **profile:** Add the GEI gap registry
- **ui:** Server-config defaults, queue-on-cap, accurate counts, modal/color polish
- **cleanup:** Guarded confirmation modal + docs (Phase 3)
- **cleanup:** Guarded rename/delete service + endpoint (Phase 2b-2)
- **cleanup:** Pure eligibility evaluator + config (Phase 2a)
- **provenance:** Track target-repo origin for safe cleanup
- **validation:** Add Zod request schemas (server-only)
- **notifications:** Add navbar activity bell
- **search:** Repo/org/ID search across migrations and batches
- **dashboard:** Enrich overview tiles with global state metadata
- **dashboard:** Add clickable section overview bar
- **card:** Add copy-error button to failed migration cards
- Add migration statistics dashboard and segment bar component
- Add logo loading state management for improved visibility
- Update logo size in README for improved visibility
- Enhance header layout with logo and improved styling for migration stats

### 🧪 Testing

- **session:** Cover rate-limit window expiry (found via mutation)
- **api:** Characterize POST endpoint validation contract
- Cover pipeline SSRF, auth-mode, and throttle helpers
- Emit-handler state machine + github helpers; coverage visibility (Tier 2/3)
- Cover security + operational logic (Tier 1)
- **manager:** Add pipeline-runner seam and orchestration tests
- **store:** Characterize SQLite persistence layer

### 🧹 Chores

- Comment out GH_ALLOW_CREDENTIAL_OVERRIDE in .env.example
- Comment out GH_ALLOW_CREDENTIAL_OVERRIDE in .env.example
- Remove outdated README screenshots section
- **ts:** Enable noUncheckedIndexedAccess, narrow all index access
- **ts:** Enable noImplicitOverride (free ratchet)
- **security:** Pin picomatch & cookie via overrides to clear audit
- **biome:** Sync config schema to installed 2.4.16
- **deps:** Upgrade all dependencies to latest
## [0.0.1] - 2026-02-17


### ♻️ Refactoring

- Centralize database schema management and update dependencies
- Update getRepoCounts calls to use GraphQL clients

### 🐛 Bug Fixes

- Remove trailing newline in applySchema function for cleaner code
- Remove unnecessary newline in initStore function for cleaner code
- Update GitHub status label from 'Operational' to 'Healthy'
- Update error handling in migration functions for clearer terminal state reporting
- Update README for improved clarity and structure, add missing badges
- Guard against null terminalPhase after monitor exits on cancel
- Cancellation flow — signal forwarding, state logic, spurious failure event
- WarningsCount overwrite, archiveSource in batch, SSE tracking cap, XFF spoofing, debounce leak
- Remove double error log in recoverOrphans, document event mutation
- **security:** Enable CSP nonces, remove unsafe-inline for scripts
- **upload:** Stream archives from disk, remove buffer double-copy
- Type-safe narrowing, SSE event IDs, source counts passthrough
- **manager:** Extract shared emit handler and pipeline result helpers
- Phase 2 — store/query optimizations
- Phase 1 — foundation utilities
- Update font files for Mona Sans and Mona Sans Mono
- Simplify font-face src declarations for Mona Sans and Mona Sans Mono
- Update type assertion for parsed data in batch and migration POST handlers
- Define Error interface with message property in app.d.ts
- Add missing Bun reference for seed script

### 🚀 Features

- Add release workflow for automated build and publish on version tags
- Enhance migration handling with support for request options and auth mode persistence
- Update Dockerfile and entrypoint.sh for improved volume ownership handling
- Update README with new features, improved auth handling, and architecture details
- Enhance migration and upload handling with support for env-pat authentication and improved retry logic
- Enhance Makefile with linting and formatting commands; refactor code for readability
- Implement AuthPill component for displaying authentication rate limits and integrate it into relevant pages
- Add batch link and GitHub status display in batch detail page
- Enhance authentication handling with support for environment PATs and improved context management
- Implement cookie-based session authentication with login/logout functionality
- Add .env to .gitignore for environment variable management
- Increase icon size in restart modals for better visibility
- Add restart functionality for failed/cancelled migrations
- Enhance progress bar visualization with segmented display for migration states
- Implement migration queue management with state updates and UI enhancements
- Enhance migration functionality with improved error handling, state management, and new utility functions
- Enhance CI workflow with linting step and concurrency management
- Integrate GitHub status API and display status in the dashboard
- Add meta description to app.html for SEO
- Add response compression for HTML/JSON and update GitHub logo
- Add database seeding script for stress-testing and include favicon
- Add CI workflow for linting, building, and Docker deployment
- Implement crash recovery for in-flight migrations with new schema and logic

