# Code quality review: findings by file

Review of `main` @ 1e55933 against the legibility bar. 332 files in scope (src/lib/**, src/routes/**, excluding tests, generated files and the styleguide). **194 pass** every measurable check. The **138** below each fail at least one and map to an issue in `file-quality-issues.sh` (A1 to A12, B1, C1, C2), except a few whose only cast is a type-guard, DOM or registry idiom, which pass. Non-measurable parts of the bar (names, why-comments) are re-checked in D1.

Measured: functions over 60 lines or 15 branches (name@line(lines/branches)), environment reads, route imports of domain internals, type casts, generic error text.

| File | Problems found | Issue |
|---|---|---|
| `lib/components/AuthFields.svelte` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/components/ErrorDetail.svelte` | long/branchy: `summarizeEvent@22(23l/16b)` | A10 |
| `lib/components/migrate/MigrationCard.svelte` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/components/migrate/MigrationProgress.svelte` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/components/NotificationBell.svelte` | 2 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/components/Octicon.svelte` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/migrate/live.svelte.ts` | long/branchy: `createGlobalEventSource@87(75l/0b)`; 5 cast(s) | A10 |
| `lib/migrate/migration-display.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/migrate/migration-form.svelte.ts` | long/branchy: `createMigrationForm@26(85l/0b)`; 3 cast(s) | A10 |
| `lib/migration-target.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/profile/migration-plan.ts` | long/branchy: `buildProfileMigrationPlan@70(68l/15b)` | A12 |
| `lib/profile/repository-analysis.ts` | long/branchy: `normalizeGitSizerMetrics@72(36l/19b)`; 1 cast(s) | A12 |
| `lib/server/application/adapters/namespace-discovery.ts` | long/branchy: `enterpriseNamespaces@89(83l/19b)`; 2 cast(s) | C2 |
| `lib/server/application/adapters/source-runtime.ts` | reads env: BITBUCKET_SERVER_ALLOW_INSECURE_HTTP | C2, B1 |
| `lib/server/application/capabilities.ts` | long/branchy: `getMigrationCapability@106(103l/14b)`; 1 cast(s) | C2 |
| `lib/server/application/dashboard-instance.ts` | long/branchy: `startDashboardInstance@43(139l/4b)`; reads env: GH_MIGRATE_USER, GH_MIGRATE_PASS, GH_MIGRATE_ALLOW_UNAUTHENTICATED | A11, B1 |
| `lib/server/application/mannequins.ts` | reads env: GHES_TARGET_ADMIN_PAT; 3 cast(s) | B1 |
| `lib/server/application/migration-policy.ts` | long/branchy: `validateAuthAvailable@73(87l/50b)`; reads env: GH_ALLOWED_SOURCE_API_URLS | C2, B1 |
| `lib/server/application/request-body.ts` | 1 cast(s) | A5 |
| `lib/server/application/self-service/inventory.ts` | 1 cast(s) | C2 |
| `lib/server/application/self-service/visible-events.ts` | long/branchy: `present@12(62l/14b)` | C2 |
| `lib/server/application/self-service/visible-jobs.ts` | 1 cast(s) | C2 |
| `lib/server/core/auth.ts` | long/branchy: `fetchLiveRateLimits@315(71l/10b)`; reads env: GH_SOURCE_APP_ID, GH_SOURCE_APP_PRIVATE_KEY, GH_SOURCE_APP_INSTALLATION_ID, GH_TARGET_APP_ID, GH_TARGET_APP_PRIVATE_KEY, GH_TARGET_APP_INSTALLATION_ID +6 | B1 |
| `lib/server/core/auth/audit.ts` | 1 cast(s) | A5 |
| `lib/server/core/auth/schema.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/core/auth/sessions.ts` | 2 cast(s) | A5 |
| `lib/server/core/auth/startup.ts` | 1 cast(s) | A5 |
| `lib/server/core/auth/users.ts` | 4 cast(s) | A5 |
| `lib/server/core/credential-scope.ts` | long/branchy: `validateCredentialScope@53(48l/19b)`; reads env: BITBUCKET_SERVER_PROJECT_KEYS, GITLAB_SOURCE_NAMESPACE, PROFILE_CONNECTION_SCOPE | A11, B1 |
| `lib/server/core/db.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/core/exporter-sandbox.ts` | reads env: EXPORTER_NETWORK, EXPORTER_MEMORY, EXPORTER_CPUS, EXPORTER_PIDS_LIMIT, EXPORTER_TMPFS_SIZE | B1 |
| `lib/server/core/ghes-target.ts` | reads env: GHES_TARGET_REMOTE_DIR, GHES_TARGET_SSH_PORT, GHES_TARGET_SSH_PRIVATE_KEY, GHES_TARGET_SSH_HOST_KEY_SHA256, GHES_TARGET_ID, GHES_TARGET_ADMIN_USERNAME +12; 1 cast(s) | B1 |
| `lib/server/core/github-status.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/core/github.ts` | long/branchy: `createProfileClient@236(75l/1b)`, `countFromPageLinks@403(38l/25b)`; reads env: GH_ALLOW_INSECURE_SOURCE_TLS; 5 cast(s) | A2, B1 |
| `lib/server/core/instance-handoff.ts` | 3 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/core/request-handler.ts` | long/branchy: `createRequestHandler@96(97l/0b)`, `<anon>@97(95l/33b)` | A11 |
| `lib/server/core/source-url.ts` | reads env: BITBUCKET_SERVER_ALLOW_INSECURE_HTTP, BITBUCKET_SERVER_URL | B1 |
| `lib/server/core/sse.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/core/targets.ts` | reads env: GH_TARGET_ORG, GHES_TARGET_ID, GHES_TARGET_API_URL, GHES_TARGET_NAME, GHES_TARGET_ORG, GH_TARGET_PAT +1 | B1 |
| `lib/server/migrate/database/batches.ts` | 11 cast(s) | A5 |
| `lib/server/migrate/database/events.ts` | 9 cast(s) | A5 |
| `lib/server/migrate/database/identity-mappings.ts` | 2 cast(s) | A5 |
| `lib/server/migrate/database/import-jobs.ts` | 3 cast(s) | A5 |
| `lib/server/migrate/database/metrics.ts` | 1 cast(s) | A5 |
| `lib/server/migrate/database/migrations.ts` | long/branchy: `rowToMigration@193(86l/28b)`; 14 cast(s) | A5 |
| `lib/server/migrate/database/schema.ts` | reads env: MIGRATION_RETENTION_DAYS, MIGRATION_RETENTION_ROWS; 1 cast(s) | A5, B1 |
| `lib/server/migrate/database/stats.ts` | long/branchy: `getMigrationStats@118(471l/84b)`; 7 cast(s) | A4 |
| `lib/server/migrate/executors/bitbucket-to-ghes.ts` | 1 cast(s) | A7 |
| `lib/server/migrate/executors/github-to-ghec.ts` | long/branchy: `runGitHubToGhecMigration@153(153l/24b)`, `resumeGitHubToGhecMigration@307(66l/8b)` | A7 |
| `lib/server/migrate/executors/gitlab-to-ghes.ts` | 1 cast(s) | A7 |
| `lib/server/migrate/executors/native-to-ghec.ts` | long/branchy: `resumeNativeToGhecMigration@126(89l/10b)` | A7 |
| `lib/server/migrate/exporters/docker.ts` | long/branchy: `submit@142(69l/6b)` | A7 |
| `lib/server/migrate/ghes/import.ts` | long/branchy: `waitForArchive@137(83l/21b)`, `execute@221(365l/91b)`; reads env: GHES_EXPORT_TIMEOUT_MS; generic error text ×1 | A1, B1, A9 |
| `lib/server/migrate/ghes/job.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/migrate/ghes/mapping.ts` | 1 cast(s) | A5 |
| `lib/server/migrate/ghes/ssh.ts` | reads env: GHES_SSH_COMMAND_TIMEOUT_MS; 1 cast(s) | B1 |
| `lib/server/migrate/github/exports.ts` | long/branchy: `resolveMigrationArchives@205(110l/4b)`, `downloadArchiveToFile@326(66l/19b)`; reads env: ARCHIVE_DIR | A7, B1 |
| `lib/server/migrate/github/monitor.ts` | long/branchy: `monitorRepositoryMigration@64(80l/3b)` | A7 |
| `lib/server/migrate/github/upload.ts` | 3 cast(s) | A7 |
| `lib/server/migrate/identity-input.ts` | long/branchy: `validateIdentityInput@58(54l/23b)` | A8 |
| `lib/server/migrate/manager.ts` | long/branchy: `restart@366(66l/12b)`; 3 cast(s) | A8 |
| `lib/server/migrate/runs/events.ts` | long/branchy: `createMigrationEventHandler@100(101l/0b)`, `<anon>@104(96l/8b)`, `<anon>@120(77l/25b)`; 1 cast(s); generic error text ×1 | A8, A9 |
| `lib/server/migrate/runs/finish.ts` | long/branchy: `createMigrationRunFinisher@19(113l/0b)`, `settleResult@37(63l/28b)` | A8 |
| `lib/server/migrate/runs/recovery.ts` | long/branchy: `recoverMigrationRuns@38(70l/8b)` | A8 |
| `lib/server/migrate/statistics-filters.ts` | 2 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/server/profile/analysis/overview.ts` | long/branchy: `summarizeGitLabEnrichment@222(74l/0b)`; 7 cast(s) | A12 |
| `lib/server/profile/collection/discovery.ts` | 1 cast(s) | A12 |
| `lib/server/profile/collection/org-resources.ts` | 1 cast(s) | A12 |
| `lib/server/profile/collection/signals.ts` | 1 cast(s) | A12 |
| `lib/server/profile/database/inventories.ts` | long/branchy: `saveProfileInventory@39(69l/5b)`, `saveSourceProfileEnrichment@144(62l/12b)`; 3 cast(s) | A5 |
| `lib/server/profile/database/namespace.ts` | 1 cast(s) | A5 |
| `lib/server/profile/database/repos.ts` | 8 cast(s) | A5 |
| `lib/server/profile/database/repository-analysis-jobs.ts` | long/branchy: `retryRepositoryAnalysisJob@148(63l/0b)`; 2 cast(s) | A5 |
| `lib/server/profile/database/repository-analysis-runs.ts` | long/branchy: `startRepositoryAnalysis@232(90l/0b)`, `<anon>@240(81l/9b)`; 8 cast(s) | A5 |
| `lib/server/profile/database/runs.ts` | 6 cast(s) | A5 |
| `lib/server/profile/database/schema.ts` | reads env: PROFILE_RETENTION_DAYS, PROFILE_RETENTION_RUNS; 1 cast(s) | A5, B1 |
| `lib/server/profile/repository-analysis/analyze-repository.ts` | long/branchy: `normalizeLfsPointers@110(28l/21b)`, `analyzeRepository@139(105l/12b)`; 1 cast(s) | A12 |
| `lib/server/profile/repository-analysis/source-auth.ts` | reads env: GH_SOURCE_APP_ID, GH_SOURCE_APP_PRIVATE_KEY, GH_SOURCE_APP_INSTALLATION_ID, GH_SOURCE_PAT | A12, B1 |
| `lib/server/profile/runner.ts` | long/branchy: `runProfile@126(151l/9b)`; 1 cast(s) | A12 |
| `lib/server/source/bitbucket/archive.ts` | long/branchy: `downloadBitbucketArchive@146(64l/9b)`; reads env: BITBUCKET_SERVER_URL, ARCHIVE_DIR, BITBUCKET_SERVER_SHARED_HOME, BITBUCKET_SERVER_SSH_PORT, BITBUCKET_SERVER_MAX_ARCHIVE_BYTES, BITBUCKET_SERVER_SSH_USERNAME +3; 1 cast(s) | A12, B1 |
| `lib/server/source/bitbucket/client.ts` | long/branchy: `paginatePages@319(55l/19b)`, `#request@385(113l/28b)`; 2 cast(s) | A2 |
| `lib/server/source/bitbucket/config.ts` | reads env: BITBUCKET_SERVER_ALLOW_INSECURE_HTTP, BITBUCKET_SERVER_URL, BITBUCKET_SERVER_USERNAME, BITBUCKET_SERVER_PASSWORD | B1 |
| `lib/server/source/bitbucket/inventory.ts` | long/branchy: `toProjectInventory@174(56l/16b)`, `streamBitbucketInventoryPages@271(100l/24b)`; 5 cast(s) | A12 |
| `lib/server/source/bitbucket/profile.ts` | long/branchy: `collectBitbucketCommitMetric@104(100l/34b)` | A3 |
| `lib/server/source/gitlab/archive.ts` | reads env: ARCHIVE_DIR, GITLAB_SOURCE_MAX_ARCHIVE_BYTES, GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS | A12, B1 |
| `lib/server/source/gitlab/ci-configuration.ts` | long/branchy: `collectGitLabCiConfigurationMetric@130(100l/29b)`; 1 cast(s) | A12 |
| `lib/server/source/gitlab/client.ts` | long/branchy: `readPaginationLinks@137(47l/29b)`, `readPaginationEvidence@185(26l/16b)`, `observeFirstPageCount@212(44l/26b)`, `readTraversalPage@257(46l/37b)`, `downloadProjectExport@539(75l/11b)`, `#send@633(123l/30b)`, `paginatePages@757(88l/30b)`; 3 cast(s) | A2 |
| `lib/server/source/gitlab/config.ts` | reads env: GITLAB_SOURCE_API_URL, GITLAB_SOURCE_PAT, GITLAB_SOURCE_PROFILE_REQUEST_BUDGET | B1 |
| `lib/server/source/gitlab/inventory.ts` | long/branchy: `streamGitLabInventoryPages@315(72l/13b)`; 2 cast(s) | A12 |
| `lib/server/source/gitlab/metrics/approval-rules.collector.ts` | long/branchy: `collectGitLabApprovalRuleMetric@26(73l/21b)` | A3 |
| `lib/server/source/gitlab/metrics/ci-variables.collector.ts` | long/branchy: `readCount@39(31l/22b)`; 2 cast(s) | A3 |
| `lib/server/source/gitlab/metrics/commits.collector.ts` | long/branchy: `collectGitLabCommitMetric@14(80l/24b)` | A3 |
| `lib/server/source/gitlab/metrics/container-registry.collector.ts` | long/branchy: `collectGitLabContainerRegistryMetric@23(96l/19b)` | A3 |
| `lib/server/source/gitlab/metrics/deploy-keys.collector.ts` | long/branchy: `collectGitLabDeployKeyMetric@21(63l/15b)` | A3 |
| `lib/server/source/gitlab/metrics/members.collector.ts` | long/branchy: `countMembers@26(83l/26b)` | A3 |
| `lib/server/source/gitlab/metrics/package-versions.collector.ts` | long/branchy: `collectGitLabPackageVersionMetric@23(61l/17b)` | A3 |
| `lib/server/source/gitlab/profile.ts` | long/branchy: `collectGitLabProfileEnrichment@25(84l/12b)`; 1 cast(s) | A12 |
| `lib/server/source/gitlab/protections.ts` | 2 cast(s) | A3 |
| `lib/server/source/gitlab/webhooks.ts` | long/branchy: `collectHooks@60(58l/19b)` | A12 |
| `lib/source-provider.ts` | 2 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/source/gitlab-metrics/fixtures.ts` | 1 cast(s) | passes (cast is a type-guard/DOM/registry idiom, not parseable data) |
| `lib/source/inventory.ts` | long/branchy: `<anon>@130(78l/15b)`; 1 cast(s) | A6 |
| `lib/source/observations.ts` | 1 cast(s) | A12 |
| `lib/source/profile.ts` | 3 cast(s) | A6 |
| `lib/sse.ts` | long/branchy: `createReconnectingEventSource@60(68l/0b)`; 2 cast(s) | A10 |
| `routes/+layout.server.ts` | long/branchy: `load@19(76l/9b)`; reads env: GITLAB_SOURCE_NAMESPACE, BITBUCKET_SERVER_PROJECT_KEYS; route imports domain internals: 3 | C1, B1 |
| `routes/+page.server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/metrics/+server.ts` | reads env: GH_MIGRATE_METRICS_TOKEN; route imports domain internals: 1 | C1, B1 |
| `routes/api/migrate/[id]/+server.ts` | route imports domain internals: 1 | C1 |
| `routes/api/migrate/[id]/confirm-restart/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/migrate/[id]/events/+server.ts` | long/branchy: `GET@17(91l/9b)`; route imports domain internals: 2 | C1 |
| `routes/api/migrate/[id]/restart/+server.ts` | long/branchy: `POST@17(52l/16b)`; route imports domain internals: 3 | C1 |
| `routes/api/migrate/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/migrate/activity/+server.ts` | route imports domain internals: 1 | C1 |
| `routes/api/migrate/batches/[id]/+server.ts` | route imports domain internals: 1 | C1 |
| `routes/api/migrate/batches/[id]/restart/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/migrate/batches/+server.ts` | route imports domain internals: 6 | C1 |
| `routes/api/migrate/events/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/profile/[id]/+server.ts` | long/branchy: `GET@24(58l/23b)`; route imports domain internals: 5 | C1 |
| `routes/api/profile/[id]/events/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/api/profile/+server.ts` | route imports domain internals: 5 | C1 |
| `routes/api/profile/queue/+server.ts` | long/branchy: `POST@22(61l/14b)`; route imports domain internals: 1 | C1 |
| `routes/api/rate-limits/+server.ts` | route imports domain internals: 2 | C1 |
| `routes/mannequins/+page.server.ts` | long/branchy: `saveMappings@161(55l/23b)`, `checkMappings@216(68l/18b)`, `applyMappings@284(80l/18b)`, `invite@412(50l/16b)`; route imports domain internals: 7; 1 cast(s) | C1 |
| `routes/migrate/[id]/+page.server.ts` | route imports domain internals: 3 | A10, C1 |
| `routes/migrate/[id]/+page.svelte` | 3 cast(s); generic error text ×2 | A10, A9 |
| `routes/migrate/+page.server.ts` | route imports domain internals: 1 | C1 |
| `routes/migrate/batches/[id]/+page.server.ts` | route imports domain internals: 2 | A10, C1 |
| `routes/migrate/batches/[id]/+page.svelte` | 2 cast(s); generic error text ×2 | A10, A9 |
| `routes/migrate/new/workflow.svelte.ts` | long/branchy: `validateMigrationStep@125(96l/26b)`; 4 cast(s); generic error text ×1 | A10, A9 |
| `routes/migrate/stats/+page.server.ts` | route imports domain internals: 2 | C1 |
| `routes/migrate/stats/+page.svelte` | 1 cast(s) | C1 |
| `routes/migrate/stats/FilterMenu.svelte` | 1 cast(s) | C1 |
| `routes/profile/[id]/+page.server.ts` | route imports domain internals: 4 | C1 |
| `routes/profile/[id]/live.svelte.ts` | long/branchy: `<anon>@38(82l/1b)` | A10 |
| `routes/profile/[id]/planner.svelte.ts` | 1 cast(s) | C1 |
| `routes/profile/+page.server.ts` | reads env: BITBUCKET_SERVER_PROJECT_KEYS; route imports domain internals: 3 | C1, B1 |
| `routes/setup/+page.server.ts` | route imports domain internals: 2 | C1 |
