import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import type { Progress } from "../../src/lib/migrate/types";
import { config } from "../../src/lib/server/core/config";
import { initializeSchema } from "../../src/lib/server/core/db";
import { buildProfileDetailRollup } from "../../src/lib/server/profile/analysis/rollup";
import { withIdentityCounts } from "../../src/lib/server/profile/collection/identity-counts";
import type { RepositoryIdentities } from "../../src/lib/server/profile/collection/identity-records";
import {
  parsePersistedCatalogMatches,
  parsePersistedRepoSignals,
} from "../../src/lib/server/profile/database/results";
import { saveTargetNameExceptions } from "../../src/lib/server/profile/database/target-names";
import type { RepoSignals } from "../../src/lib/server/profile/types";
import { DOMAIN_STORES } from "../../src/lib/server/schemas";
import { BITBUCKET_CLOUD_API_URL } from "../../src/lib/source/editions";
import { gitLabMetricFixtures } from "../../src/lib/source/gitlab-metrics/fixtures";
import { mappingKey } from "../../src/lib/source/mapping-key";

const dataDir = ".e2e-data";
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const db = new Database(`${dataDir}/gh-migrate.db`, { create: true });
initializeSchema(db, DOMAIN_STORES);
db.run(
  "INSERT INTO target_organizations (target_profile_id,target_api_url,organization) VALUES (?,?,?)",
  ["enterprise", "https://ghes.example/api/v3", "bitbucket-migration-test"],
);

const insert = db.prepare(`
  INSERT INTO migrations (
    id, batch_id, source_api_url, source_org, source_repo,
    target_org, target_repo, state, started_at, completed_at, elapsed_seconds
  ) VALUES (?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, 60)
`);
const nowMs = Date.now();
const completedAt = new Date(nowMs).toISOString();
const startedAt = new Date(nowMs - 60_000).toISOString();

insert.run(
  "seed-e2e-migration-one",
  "seed-e2e-batch-one",
  "https://api.github.com",
  "source-one",
  "repository-one",
  "target-one",
  "repository-one",
  startedAt,
  completedAt,
);
insert.run(
  "seed-e2e-migration-two",
  "seed-e2e-batch-two",
  "https://api.github.com",
  "source-two",
  "repository-two",
  "target-two",
  "repository-two",
  startedAt,
  completedAt,
);

const unverifiedProgress: Progress = {
  current: {
    timestamp: completedAt,
    migrationState: "SUCCEEDED",
    failureReason: "",
    migrationLogUrl: "",
    warningsCount: 0,
    repoExists: true,
    countsAuthoritative: false,
    repoSize: 0,
    commits: 0,
    branches: 0,
    tags: 0,
    issues: 0,
    pullRequests: 0,
    releases: 0,
    phase: "SUCCEEDED",
    elapsed: 60,
  },
  previous: null,
  deltaCommits: 0,
  deltaBranches: 0,
  deltaTags: 0,
  deltaIssues: 0,
  deltaPRs: 0,
  deltaReleases: 0,
  deltaSize: 0,
  commitsPerMin: 0,
  issuesPerMin: 0,
};
db.prepare(
  `INSERT INTO events (migration_id, event_type, phase, payload, created_at)
   VALUES ('seed-e2e-migration-two', 'complete', 'SUCCEEDED', ?, ?)`,
).run(
  JSON.stringify({ progress: unverifiedProgress, sourceCounts: null, elapsed: 60 }),
  completedAt,
);

db.prepare(
  `INSERT INTO migrations (
     id, source_provider, source_api_url,
     target_profile_id, target_platform, target_api_url,
     source_org, source_repo, target_org, target_repo,
     state, started_at, completed_at, elapsed_seconds
   ) VALUES (?, 'gitlab', ?, 'seed-e2e-ghes', 'ghes', ?, ?, ?, ?, ?, 'succeeded', ?, ?, 90)`,
).run(
  "seed-e2e-ghes-detail",
  "https://gitlab.example.com/api/v4",
  "https://target.ghes.example.com/api/v3",
  "platform/services",
  "widget",
  "e2e-target",
  "widget",
  startedAt,
  completedAt,
);

db.prepare(
  `INSERT INTO migrations (
     id, source_api_url, source_org, source_repo,
     target_org, target_repo, state, started_at, failure_reason, request_options, batch_id
   ) VALUES (?, ?, ?, ?, ?, ?, 'reconciliation_required', ?, ?, '{"noSslVerify":true}', 'seed-restart-batch')`,
).run(
  "seed-e2e-reconciliation",
  "https://api.github.com",
  "source-review",
  "repository-review",
  "target-review",
  "repository-review",
  startedAt,
  "Remote migration status could not be determined",
);

db.prepare(
  `INSERT INTO migrations (
     id, source_api_url, source_org, source_repo, target_org, target_repo, target_platform,
     target_profile_id, target_api_url, github_migration_id, state, started_at, failure_reason
   ) VALUES ('seed-e2e-unsupported-review', 'https://api.github.com', 'source-review', 'legacy',
     'target-review', ?, 'ghes', 'enterprise', 'https://ghes.example/api/v3', 'saved-import',
     'reconciliation_required', ?, 'No executor is available for this route.')`,
).run(`legacy-${"repository".repeat(7)}`, startedAt);

for (const [id, state] of [
  ["seed-ghes-review", "reconciliation_required"],
  ["seed-ghes-waiting", "queued"],
] as const) {
  db.query(`INSERT INTO migrations (id, source_provider, source_api_url, source_org, source_repo,
    target_org, target_repo, target_platform, target_profile_id, target_api_url, state, started_at)
    VALUES (?, 'bitbucket-server', 'https://bitbucket.invalid', 'project', ?, 'destination',
      'archive', 'ghes', 'enterprise', 'https://ghes.example/api/v3', ?, ?)`).run(
    id,
    "repository".repeat(8),
    state,
    "2021-03-01T12:00:00.000Z",
  );
}
db.query(`INSERT INTO ghes_import_jobs (id, migration_id, phase, ghes_import_id, created_at, updated_at)
  VALUES ('review-job', 'seed-ghes-review', 'importing', 'fixture-guid', ?, ?)`).run(
  startedAt,
  startedAt,
);

// A GHES import that stopped before import because names already exist on GHES
// without a decision. Batched, so single-mode Bitbucket-to-GHES statistics stay empty.
const decisionsAt = completedAt;
const decisionsReason =
  "3 decisions needed before GHES import fixture-decisions-guid: jsmith already exists on ghes.example; project_admin_access already exists in bitbucket-migration-test; and 1 more. Nothing was imported. The prepared archive is kept on GHES.";
db.query(`INSERT INTO migrations (id, source_provider, source_api_url, source_org, source_repo,
  target_org, target_repo, target_platform, target_profile_id, target_api_url, state, started_at,
  completed_at, elapsed_seconds, failure_reason, batch_id)
  VALUES ('seed-ghes-decisions', 'bitbucket-server', 'https://bitbucket.invalid', 'PLATFORM', ?,
    'bitbucket-migration-test', ?, 'ghes', 'enterprise', 'https://ghes.example/api/v3', 'failed',
    ?, ?, 42, ?, 'seed-ghes-decisions-batch')`).run(
  `payments-${"ledger-".repeat(6)}service`,
  `payments-${"ledger-".repeat(6)}service`,
  decisionsAt,
  decisionsAt,
  decisionsReason,
);
db.query(`INSERT INTO ghes_import_jobs (id, migration_id, phase, ghes_import_id, failure_reason,
  created_at, updated_at) VALUES ('decisions-job', 'seed-ghes-decisions', 'mapping',
  'fixture-decisions-guid', ?, ?, ?)`).run(decisionsReason, decisionsAt, decisionsAt);
const decisionEvent = db.prepare(`INSERT INTO events (migration_id, event_type, payload, created_at)
  VALUES ('seed-ghes-decisions', 'step', ?, ?)`);
for (const payload of [
  { message: "Preparing archive on GHES", executorPhase: "preparing" },
  { message: "Applying mappings on GHES for this repository's import", executorPhase: "mapping" },
  {
    message: "3 names already exist on GHES without a decision",
    executorPhase: "mapping",
    identityDecisions: {
      count: 3,
      names: [
        { kind: "user", name: "jsmith" },
        { kind: "team", name: "project_admin_access" },
        { kind: "user", name: `release-${"automation-".repeat(8)}bot` },
      ],
    },
  },
]) {
  decisionEvent.run(JSON.stringify(payload), decisionsAt);
}

db.prepare(
  `INSERT INTO migration_identity_mappings
   (target_api_url, target_org, source_kind, source_identity, target_login, status,
    updated_at, reclaim_status, reclaim_checked_at)
   VALUES ('https://api.github.com', 'archive-org', 'mannequin-login', 'archived-alice', 'archived-user',
    'approved', ?, ?, ?)`,
).run(completedAt, JSON.stringify({ text: "Claimed their history", tone: "success" }), completedAt);

// A saved GHES mannequin mapping used to expose a second invitation form.
db.prepare(
  `INSERT INTO migration_identity_mappings
   (target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
   VALUES ('https://ghes.example/api/v3', 'bitbucket-migration-test', 'mannequin-login',
     'mapped-contributor', 'destination-member', 'approved', ?)`,
).run(completedAt);

// GHES names that already exist without a decision, and one mapped, for
// Mappings. Identities belong to the configured Bitbucket source.
// A user decision covers the whole GHES instance (empty organization); a team
// merge belongs to its organization.
const identity = db.prepare(`INSERT INTO migration_identity_mappings
  (source_origin, target_api_url, target_org, source_kind, source_identity, target_login, decision, status, updated_at)
  VALUES (?7, 'https://ghes.example/api/v3',
    CASE WHEN ?1 LIKE '%:team' THEN 'bitbucket-migration-test' ELSE '' END, ?1, ?2, ?3, ?4, ?5, ?6)`);
for (const [kind, name, login, decision, status] of [
  ["ghe-migrator:bitbucket-server", "jsmith", null, "map", "unmapped"],
  ["ghe-migrator:bitbucket-server", "admin", null, "map", "unmapped"],
  [
    "ghe-migrator:bitbucket-server",
    `release-${"automation-".repeat(8)}bot`,
    null,
    "map",
    "unmapped",
  ],
  ["ghe-migrator:bitbucket-server", "alee", "alee-bitbucket", "map", "approved"],
  ["ghe-migrator:bitbucket-server:team", "project_admin_access", null, "map", "unmapped"],
  ["ghe-migrator:bitbucket-server:team", "release_managers", null, "map", "unmapped"],
] as const) {
  identity.run(
    kind,
    mappingKey("https://bitbucket.invalid/rest/api/1.0", name),
    login,
    decision,
    status,
    decisionsAt,
    "https://bitbucket.invalid",
  );
}

db.prepare(
  `INSERT INTO migrations (
     id, source_api_url, source_org, source_repo,
     target_org, target_repo, state, started_at
   ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
).run(
  "seed-e2e-ghe-active",
  "https://api.acme.ghe.com",
  "tenant",
  "live-repo",
  "e2e-target",
  "live-repo",
  startedAt,
);

db.prepare(
  `INSERT INTO profile_runs
     (id, source_api_url, org, state, total_repos, profiled_repos, blockers, warnings, org_resources, started_at, completed_at)
  VALUES (?, ?, ?, 'completed', 2, 2, 1, 0, '{"counts":{"teams":0}}', ?, ?)`,
).run("seed-e2e-profile", "https://ghes.example.com/api/v3", "e2e-source", startedAt, completedAt);

function profileSignals(name: string): RepoSignals {
  return {
    name,
    nameWithOwner: `e2e-source/${name}`,
    visibility: "PRIVATE",
    isArchived: false,
    isFork: false,
    isEmpty: false,
    diskUsageKb: 1024,
    hasWiki: false,
    hasIssues: true,
    hasProjects: false,
    hasDiscussions: false,
    hasPages: false,
    defaultBranch: "main",
    pushedAt: startedAt,
    updatedAt: startedAt,
    commitsCount: 10,
    discussionsCount: 0,
    projectsV2Count: 0,
    environmentsCount: 0,
    releaseAssetBytes: 0,
    releaseAssetScanComplete: true,
    branchRuleScanComplete: true,
    stargazerCount: 0,
    watcherCount: 0,
    forkCount: 0,
    rulesetCount: 0,
    branchProtectionRuleCount: 0,
    branchProtectionRulesUsingUnmigratedFeatures: 0,
    packagesCount: 0,
    usesLfs: false,
    workflowFileCount: 0,
    webhooksCount: 0,
    hasCodeScanningAlerts: false,
    collaboratorsCount: 0,
    tagProtectionCount: 0,
    issuesCount: 1,
    pullRequestsCount: 1,
    branchesCount: 1,
    tagsCount: 0,
    releasesCount: 0,
  };
}

const insertProfileRepo = db.prepare(
  `INSERT INTO profile_repos
     (run_id, name_with_owner, signals, blockers, warnings, infos, applying_considerations, created_at)
   VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
);
const readyProfileRepo = insertProfileRepo.run(
  "seed-e2e-profile",
  "e2e-source/ready-repo",
  JSON.stringify(profileSignals("ready-repo")),
  0,
  0,
  JSON.stringify([{ catalogEntryId: "actions-run-history", evidence: "1 workflow" }]),
  startedAt,
);
const blockedProfileRepo = insertProfileRepo.run(
  "seed-e2e-profile",
  "e2e-source/blocked-repo",
  JSON.stringify(profileSignals("blocked-repo")),
  1,
  0,
  JSON.stringify([{ catalogEntryId: "release-size-limit", evidence: "Estimated over limit" }]),
  startedAt,
);

const readinessFixtureId = "seed-e2e-incomplete-readiness";
const readinessFixtureOrg = "readiness-fixture";
db.prepare(
  `INSERT INTO profile_runs
     (id, source_api_url, org, state, total_repos, profiled_repos, blockers, warnings, started_at, completed_at)
   VALUES (?, ?, ?, 'completed', 4, 4, 1, 0, ?, ?)`,
).run(
  readinessFixtureId,
  "https://ghes.example.com/api/v3",
  readinessFixtureOrg,
  startedAt,
  completedAt,
);
const partialEvidence = { branchRuleScanComplete: false, releaseAssetScanComplete: false };
const readinessFixtureRepos = [
  { name: "clean-repository", signals: {}, blockers: 0 },
  {
    name: "empty-repository",
    signals: {
      ...partialEvidence,
      isEmpty: true,
      defaultBranch: null,
      commitsCount: 0,
      branchesCount: 0,
    },
    blockers: 0,
  },
  {
    name: "repository-with-a-long-name-and-incomplete-readiness-evidence",
    signals: partialEvidence,
    blockers: 0,
  },
  {
    name: "blocked-repository",
    signals: {
      isEmpty: true,
      defaultBranch: null,
      commitsCount: 0,
      branchesCount: 0,
      releaseAssetScanComplete: false,
    },
    blockers: 1,
  },
];
for (const { name, signals, blockers } of readinessFixtureRepos) {
  const path = `${readinessFixtureOrg}/${name}`;
  insertProfileRepo.run(
    readinessFixtureId,
    path,
    JSON.stringify({ ...profileSignals(name), ...signals, nameWithOwner: path }),
    blockers,
    0,
    "[]",
    startedAt,
  );
}

const loadRollupRepos = db.query<
  {
    nameWithOwner: string;
    signals: string;
    blockers: number;
    warnings: number;
    infos: number;
    matches: string;
  },
  [string]
>(`SELECT name_with_owner AS nameWithOwner, signals, blockers, warnings, infos,
          applying_considerations AS matches
   FROM profile_repos WHERE run_id = ? ORDER BY name_with_owner`);
const storeRollup = db.prepare("UPDATE profile_runs SET detail_rollup = ? WHERE id = ?");
for (const id of ["seed-e2e-profile", readinessFixtureId]) {
  const repos = loadRollupRepos.all(id).map(({ signals, matches, ...repo }) => ({
    ...repo,
    signals: parsePersistedRepoSignals(signals),
    catalogMatches: parsePersistedCatalogMatches(matches),
  }));
  storeRollup.run(JSON.stringify(buildProfileDetailRollup(repos)), id);
}

db.prepare(
  `INSERT INTO profile_repository_analysis_runs
     (id, profile_run_id, state, policy_version, selected_repo_count, completed_repo_count,
      failed_repo_count, unknown_size_repo_count, estimated_clone_bytes,
      estimated_peak_workspace_bytes, started_at, completed_at)
   VALUES (?, ?, 'completed', 1, 2, 1, 1, 0, 2097152, 3145728, ?, ?)`,
).run("seed-e2e-analysis", "seed-e2e-profile", startedAt, completedAt);

const insertAnalysisJob = db.prepare(
  `INSERT INTO profile_repository_analysis_jobs
     (id, analysis_run_id, profile_repo_id, name_with_owner, state, priority,
      priority_reasons, estimated_workspace_bytes, attempt, started_at, completed_at,
      failure_reason)
   VALUES (?, 'seed-e2e-analysis', ?, ?, ?, 0, '[]', 3145728, 1, ?, ?, ?)`,
);
insertAnalysisJob.run(
  "seed-e2e-analysis-ready",
  Number(readyProfileRepo.lastInsertRowid),
  "e2e-source/ready-repo",
  "failed",
  startedAt,
  completedAt,
  "Fixture clone failure",
);
insertAnalysisJob.run(
  "seed-e2e-analysis-blocked",
  Number(blockedProfileRepo.lastInsertRowid),
  "e2e-source/blocked-repo",
  "succeeded",
  startedAt,
  completedAt,
  null,
);

db.prepare(
  `INSERT INTO profile_repository_analysis_results
     (id, analysis_job_id, attempt, captured_at, source_ref_fingerprint,
      mirror_size_bytes, git_version, git_lfs_version, git_sizer_version, metrics)
    VALUES (?, ?, 1, ?, ?, 1048576, ?, ?, ?, ?)`,
).run(
  "seed-e2e-analysis-result",
  "seed-e2e-analysis-blocked",
  completedAt,
  "sha256:fixture",
  "git version 2.49.1",
  "git-lfs/3.6.0",
  "git-sizer 1.5.0",
  JSON.stringify({
    uniqueCommitCount: {
      description: "The total number of distinct commit objects",
      value: 18_420,
      unit: "",
      prefixes: "metric",
      referenceValue: 500_000,
      levelOfConcern: 0,
    },
    uniqueBlobCount: {
      description: "The total number of distinct blob objects",
      value: 82_115,
      unit: "",
      prefixes: "metric",
      referenceValue: 500_000,
      levelOfConcern: 0,
    },
    uniqueBlobSize: {
      description: "The total size of distinct blob objects",
      value: 1_073_741_824,
      unit: "B",
      prefixes: "binary",
      referenceValue: 10_000_000_000,
      levelOfConcern: 0,
    },
    referenceCount: {
      description: "The total number of references",
      value: 146,
      unit: "",
      prefixes: "metric",
      referenceValue: 25_000,
      levelOfConcern: 0,
    },
    maxCheckoutPathLength: {
      description: "The maximum path length in any checkout",
      value: 118,
      unit: "B",
      prefixes: "metric",
      referenceValue: 100,
      levelOfConcern: 0,
      objectDescription: "refs/heads/main:src/platform/migrations/repository.ts",
    },
    maxBlobSize: {
      description: "The size of the largest blob object",
      value: 120_000_000,
      unit: "B",
      prefixes: "binary",
      referenceValue: 10_000_000,
      levelOfConcern: 12,
      objectName: "abc123",
      objectDescription: "refs/heads/main:fixtures/archive.bin",
    },
  }),
);

db.prepare(
  `INSERT INTO profile_runs
     (id, source_provider, source_api_url, org, state, total_repos, profiled_repos, started_at, completed_at)
   VALUES (?, 'gitlab', ?, ?, 'completed', 2, 2, ?, ?)`,
).run(
  "seed-e2e-gitlab-profile",
  "https://gitlab.example.com/api/v4",
  "platform/products/services",
  startedAt,
  completedAt,
);

const gitLabRepoName = "payments-api-with-a-long-repository-name-for-the-migration-plan";
const gitLabProjects = [
  {
    provider: "gitlab",
    sourceId: "101",
    path: `platform/products/services/prof01/${gitLabRepoName}`,
    name: gitLabRepoName,
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    lastActivityAt: startedAt,
    repositorySizeBytes: { kind: "exact", value: 1_048_576 },
    storageSizeBytes: { kind: "exact", value: 1_310_720 },
    lfsObjectsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    packagesSizeBytes: { kind: "exact", value: 262_144 },
    wikiSizeBytes: { kind: "exact", value: 0 },
    uploadsSizeBytes: { kind: "exact", value: 0 },
    jobArtifactsSizeBytes: { kind: "exact", value: 4096 },
    pipelineArtifactsSizeBytes: { kind: "exact", value: 0 },
    snippetsSizeBytes: { kind: "exact", value: 0 },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
  },
  {
    provider: "gitlab",
    sourceId: "102",
    path: `platform/products/services/prof02/${gitLabRepoName}`,
    name: gitLabRepoName,
    visibility: "internal",
    archived: true,
    defaultBranch: null,
    lastActivityAt: startedAt,
    repositorySizeBytes: { kind: "exact", value: 524_288 },
    storageSizeBytes: { kind: "exact", value: 524_288 },
    lfsObjectsSizeBytes: { kind: "exact", value: 0 },
    packagesSizeBytes: { kind: "exact", value: 0 },
    wikiSizeBytes: { kind: "exact", value: 0 },
    uploadsSizeBytes: { kind: "exact", value: 0 },
    jobArtifactsSizeBytes: { kind: "unavailable", reason: "forbidden" },
    pipelineArtifactsSizeBytes: { kind: "exact", value: 0 },
    snippetsSizeBytes: { kind: "exact", value: 0 },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
  },
] as const;
const records = (...names: string[]) =>
  names.map((displayName) => ({
    sourceIdentity: mappingKey("https://gitlab.example.com/api/v4", displayName),
    displayName,
  }));
const fixtureIdentities = new Map<string, RepositoryIdentities>([
  [
    "101",
    {
      people: { kind: "exact", records: records("shared", "alice") },
      teams: { kind: "exact", records: [] },
    },
  ],
  [
    "102",
    {
      people: { kind: "at-least", records: records("shared", "bob") },
      teams: { kind: "unavailable", reason: "forbidden" },
    },
  ],
]);
const countedInventory = withIdentityCounts(
  {
    version: 1,
    provider: "gitlab",
    sourceApiUrl: "https://gitlab.example.com/api/v4",
    namespace: "platform/products/services",
    projectCount: { kind: "at-least", value: gitLabProjects.length },
    projects: [...gitLabProjects],
  },
  fixtureIdentities,
);
const gitLabFixtureMetrics = gitLabMetricFixtures();
const gitLabSummary = {
  identityCounts: countedInventory.identityCounts?.all,
  projectCount: { kind: "at-least", value: gitLabProjects.length },
  projectsCaptured: 2,
  visibility: { public: 0, private: 1, internal: 1 },
  archivedProjects: 1,
  projectsWithoutDefaultBranch: 1,
  storage: {
    repositorySizeBytes: { kind: "exact", value: 1_572_864 },
    storageSizeBytes: { kind: "exact", value: 1_835_008 },
    lfsObjectsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    packagesSizeBytes: { kind: "exact", value: 262_144 },
    wikiSizeBytes: { kind: "exact", value: 0 },
    uploadsSizeBytes: { kind: "exact", value: 0 },
    jobArtifactsSizeBytes: { kind: "at-least", value: 4096 },
    pipelineArtifactsSizeBytes: { kind: "exact", value: 0 },
    snippetsSizeBytes: { kind: "exact", value: 0 },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
  },
  metrics: {
    ...Object.fromEntries(
      Object.entries(gitLabFixtureMetrics).map(([key, { observation }]) => [
        key,
        observation.kind === "unavailable"
          ? { kind: "unavailable", reason: observation.reason }
          : { kind: observation.kind, value: observation.value },
      ]),
    ),
    commits: { kind: "exact", value: 42 },
    tags: { kind: "unavailable", reason: "malformed" },
    releases: { kind: "unavailable", reason: "malformed" },
    ciConfiguration: { kind: "at-least", value: 1 },
    protectedBranches: { kind: "exact", value: 3 },
    inheritedProtectedBranches: { kind: "unavailable", reason: "not-reported" },
    protectedTags: { kind: "at-least", value: 2 },
    projectWebhooks: { kind: "exact", value: 0 },
    groupWebhooks: { kind: "at-least", value: 2 },
    ciVariables: { kind: "exact", value: 6 },
    approvalRules: { kind: "at-least", value: 3 },
    mirrors: { kind: "exact", value: 2 },
    packageVersions: { kind: "at-least", value: 7 },
    containerRegistry: { kind: "at-least", value: 2 },
    deployKeys: { kind: "at-least", value: 3 },
  },
  containerRegistryTags: { kind: "unavailable", reason: "not-reported" },
  approvalPolicy: { requiresApprovals: true, hasRequiredProtectedBranchRules: true },
  pullMirrorProjects: { kind: "at-least", value: 1 },
  deployKeyAccess: {
    readOnly: { kind: "at-least", value: 2 },
    pushCapable: { kind: "at-least", value: 1 },
  },
  webhookEvents: { projectWebhooks: [], groupWebhooks: ["deployment", "pipeline"] },
  membershipScopes: gitLabFixtureMetrics.members.scopes,
  membershipScopesOmitted: 3,
};
db.prepare(
  `INSERT INTO profile_source_inventories (run_id, project_count, identity_counts, summary, fetched_at)
   VALUES (?, ?, ?, ?, ?)`,
).run(
  "seed-e2e-gitlab-profile",
  JSON.stringify(gitLabSummary.projectCount),
  JSON.stringify(countedInventory.identityCounts),
  JSON.stringify(gitLabSummary),
  completedAt,
);
const insertInventoryProject = db.prepare(
  `INSERT INTO profile_source_inventory_projects
     (run_id, position, source_id, path, payload, identities)
   VALUES (?, ?, ?, ?, ?, ?)`,
);
for (const [position, project] of countedInventory.projects.entries()) {
  insertInventoryProject.run(
    "seed-e2e-gitlab-profile",
    position,
    project.sourceId,
    project.path,
    JSON.stringify(project),
    JSON.stringify(fixtureIdentities.get(project.sourceId)),
  );
}

saveTargetNameExceptions(db, "seed-e2e-gitlab-profile", "gitlab", "platform/products/services");

const zero = { kind: "exact", value: 0 } as const;
const exactCount = (value: number) => ({ kind: "exact", value }) as const;
for (const mapped of [false, true]) {
  const namespace = mapped ? "cutover-clear" : "cutover-review";
  const id = `seed-e2e-${namespace}`;
  const project = { ...gitLabProjects[0], path: `${namespace}/${gitLabRepoName}` };
  const people = records(
    ...(mapped ? ["mapped-alice", "mapped-bob"] : ["unmapped-alice", "unmapped-bob"]),
  );
  const teams = records(mapped ? "mapped-team" : "unmapped-team");
  db.prepare(
    `INSERT INTO profile_runs
       (id, source_provider, source_api_url, org, state, total_repos, profiled_repos, started_at, completed_at)
     VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)`,
  ).run(
    id,
    "gitlab",
    "https://gitlab.example.com/api/v4",
    namespace,
    "completed",
    startedAt,
    completedAt,
  );
  const identityCounts = { people: exactCount(people.length), teams: exactCount(teams.length) };
  const inventory = {
    ...gitLabSummary,
    projectCount: exactCount(1),
    projectsCaptured: 1,
    identityCounts,
    visibility: { private: 1, internal: 0, public: 0 },
    archivedProjects: 0,
    projectsWithoutDefaultBranch: 0,
    storage: Object.fromEntries(Object.keys(gitLabSummary.storage).map((key) => [key, zero])),
    metrics: {
      ...Object.fromEntries(Object.keys(gitLabSummary.metrics).map((key) => [key, zero])),
      approvalRules: mapped ? zero : { kind: "unavailable", reason: "forbidden" },
      protectedBranches: mapped ? zero : exactCount(3),
    },
    containerRegistryTags: zero,
    membershipScopes: mapped
      ? []
      : gitLabSummary.membershipScopes.map((scope) => ({
          ...scope,
          path: scope.kind === "project" ? project.path : namespace,
        })),
    membershipScopesOmitted: 0,
    pullMirrorProjects: mapped ? zero : { kind: "unavailable", reason: "forbidden" },
    approvalPolicy: {
      requiresApprovals: mapped ? false : null,
      hasRequiredProtectedBranchRules: null,
    },
  };
  db.prepare(
    `INSERT INTO profile_source_inventories (run_id, project_count, identity_counts, summary, fetched_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    id,
    JSON.stringify(inventory.projectCount),
    JSON.stringify({ all: identityCounts, direct: identityCounts }),
    JSON.stringify(inventory),
    completedAt,
  );
  insertInventoryProject.run(
    id,
    0,
    project.sourceId,
    project.path,
    JSON.stringify(project),
    JSON.stringify({
      people: { kind: "exact", records: people },
      teams: { kind: "exact", records: teams },
    }),
  );
  if (mapped) {
    for (const person of people)
      identity.run(
        "ghe-migrator:gitlab",
        person.sourceIdentity,
        person.displayName,
        "map",
        "approved",
        completedAt,
        "https://gitlab.example.com",
      );
    for (const team of teams)
      identity.run(
        "ghe-migrator:gitlab:team",
        team.sourceIdentity,
        team.displayName,
        "map",
        "approved",
        completedAt,
        "https://gitlab.example.com",
      );
  }
}

db.prepare(
  `INSERT INTO profile_runs
     (id, source_provider, source_api_url, org, state, total_repos, profiled_repos, started_at, completed_at)
   VALUES (?, 'bitbucket-server', ?, ?, 'completed', 2, 2, ?, ?)`,
).run(
  "seed-e2e-bitbucket-profile",
  "https://bitbucket.invalid/rest/api/1.0",
  "PLATFORM",
  startedAt,
  completedAt,
);

const bitbucketProjects = [
  {
    provider: "bitbucket-server",
    sourceId: "201",
    path: "PLATFORM/payments-api",
    name: "Payments API",
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    lastActivityAt: startedAt,
    repositorySizeBytes: { kind: "exact", value: 2_097_152 },
    storageSizeBytes: { kind: "exact", value: 2_097_152 },
    lfsObjectsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    packagesSizeBytes: { kind: "unavailable", reason: "not-reported" },
    wikiSizeBytes: { kind: "unavailable", reason: "not-reported" },
    uploadsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    jobArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    pipelineArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    snippetsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
    providerDetails: {
      provider: "bitbucket-server",
      webUrl: "https://bitbucket.example.com/projects/PLATFORM/repos/payments-api/browse",
      description: "Payments API",
      scmId: "git",
      forkable: true,
      rootLfsRules: "found",
      state: "AVAILABLE",
    },
  },
  {
    provider: "bitbucket-server",
    sourceId: "202",
    path: "PLATFORM/legacy-web-with-a-long-repository-name-for-mobile-layout-checks",
    name: "Legacy Web",
    visibility: "public",
    archived: true,
    defaultBranch: null,
    lastActivityAt: startedAt,
    repositorySizeBytes: { kind: "unavailable", reason: "not-reported" },
    storageSizeBytes: { kind: "unavailable", reason: "not-reported" },
    lfsObjectsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    packagesSizeBytes: { kind: "unavailable", reason: "not-reported" },
    wikiSizeBytes: { kind: "unavailable", reason: "not-reported" },
    uploadsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    jobArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    pipelineArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    snippetsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
    providerDetails: {
      provider: "bitbucket-server",
      webUrl: "https://bitbucket.example.com/projects/PLATFORM/repos/legacy-web/browse",
      scmId: "git",
      forkable: false,
      rootLfsRules: "none",
      state: "ARCHIVED",
    },
  },
] as const;
const bitbucketCounts = { people: exactCount(1), teams: exactCount(1) };
const bitbucketSummary = {
  projectCount: { kind: "exact", value: bitbucketProjects.length },
  projectsCaptured: 2,
  identityCounts: bitbucketCounts,
  visibility: { public: 1, private: 1, internal: 0 },
  metrics: {
    forks: exactCount(2),
    commits: exactCount(95),
    pullRequests: exactCount(67),
    branches: exactCount(97),
    tags: exactCount(6),
  },
  archivedProjects: 1,
  projectsWithoutDefaultBranch: 1,
  storage: {
    repositorySizeBytes: { kind: "unavailable", reason: "not-reported" },
    storageSizeBytes: { kind: "unavailable", reason: "not-reported" },
    lfsObjectsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    packagesSizeBytes: { kind: "unavailable", reason: "not-reported" },
    wikiSizeBytes: { kind: "unavailable", reason: "not-reported" },
    uploadsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    jobArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    pipelineArtifactsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    snippetsSizeBytes: { kind: "unavailable", reason: "not-reported" },
    containerRegistrySizeBytes: { kind: "unavailable", reason: "not-reported" },
  },
};
db.prepare(
  `INSERT INTO profile_source_inventories (run_id, project_count, identity_counts, summary, fetched_at)
   VALUES (?, ?, ?, ?, ?)`,
).run(
  "seed-e2e-bitbucket-profile",
  JSON.stringify(bitbucketSummary.projectCount),
  JSON.stringify({ all: bitbucketCounts, direct: bitbucketCounts }),
  JSON.stringify(bitbucketSummary),
  completedAt,
);
for (const [position, project] of bitbucketProjects.entries()) {
  insertInventoryProject.run(
    "seed-e2e-bitbucket-profile",
    position,
    project.sourceId,
    project.path,
    JSON.stringify(project),
    JSON.stringify({
      people: {
        kind: "exact",
        records: position
          ? []
          : [
              {
                sourceIdentity: mappingKey(
                  "https://bitbucket.invalid/rest/api/1.0",
                  "fixture-bb-person",
                ),
                displayName: "Fixture Person",
                login: "fixture-bb-person",
              },
            ],
      },
      teams: {
        kind: "exact",
        records: position
          ? []
          : [
              {
                sourceIdentity: mappingKey(
                  "https://bitbucket.invalid/rest/api/1.0",
                  "fixture-bb-team",
                ),
                displayName: "Fixture Team",
              },
            ],
      },
    }),
  );
}

// The configured-target wizard uses the active Bitbucket Cloud connection.
if (config.sources.bitbucket.edition() === "cloud") {
  const componentRepositories = Array.from({ length: 199 }, (_, index) => {
    const name = `service-${String(index).padStart(3, "0")}-with-a-long-repository-name-for-mobile-layout`;
    return {
      ...bitbucketProjects[0],
      sourceId: String(1000 + index),
      path: `components/${name}`,
      name,
    };
  });
  for (const [workspace, projects] of [
    ["components", componentRepositories],
    [
      "platform",
      bitbucketProjects.map((project) => ({ ...project, path: project.path.toLowerCase() })),
    ],
  ] as const) {
    const id = `seed-e2e-batch-picker-${workspace}`;
    const count = projects.length;
    db.run(
      `INSERT INTO profile_runs
        (id, source_provider, source_api_url, org, state, total_repos, profiled_repos, started_at, completed_at)
       VALUES (?, 'bitbucket-server', ?, ?, 'completed', ?, ?, ?, ?)`,
      [id, BITBUCKET_CLOUD_API_URL, workspace, count, count, startedAt, completedAt],
    );
    db.run(
      `INSERT INTO profile_source_inventories (run_id, project_count, summary, fetched_at)
       VALUES (?, ?, ?, ?)`,
      [
        id,
        JSON.stringify(exactCount(count)),
        JSON.stringify({
          ...bitbucketSummary,
          projectCount: exactCount(count),
          projectsCaptured: count,
        }),
        completedAt,
      ],
    );
    for (const [position, project] of projects.entries()) {
      insertInventoryProject.run(
        id,
        position,
        project.sourceId,
        project.path,
        JSON.stringify(project),
        null,
      );
    }
  }
}

db.run(`
  INSERT INTO profile_runs
    (id, source_provider, source_api_url, org, state, total_repos, profiled_repos, started_at, completed_at)
  SELECT 'seed-e2e-bitbucket-no-lfs', source_provider, source_api_url, 'LFS-FALLBACK', state,
    total_repos, profiled_repos, started_at, completed_at
  FROM profile_runs WHERE id = 'seed-e2e-bitbucket-profile'
`);
db.run(`
  INSERT INTO profile_source_inventories (run_id, project_count, summary, fetched_at)
  SELECT 'seed-e2e-bitbucket-no-lfs', project_count, json_remove(summary, '$.identityCounts'), fetched_at
  FROM profile_source_inventories WHERE run_id = 'seed-e2e-bitbucket-profile'
`);
db.run(`
  INSERT INTO profile_source_inventory_projects (run_id, position, source_id, path, payload)
  SELECT 'seed-e2e-bitbucket-no-lfs', position, source_id, replace(path, 'PLATFORM/', 'LFS-FALLBACK/'),
    json_set(payload, '$.path', replace(path, 'PLATFORM/', 'LFS-FALLBACK/'),
      '$.providerDetails.rootLfsRules', 'none')
  FROM profile_source_inventory_projects WHERE run_id = 'seed-e2e-bitbucket-profile'
`);

const insertFailedNativeMigration = db.prepare(
  `INSERT INTO migrations (
     id, source_provider, source_api_url, source_org, source_repo,
     target_org, target_repo, state, failure_reason, started_at, completed_at
   ) VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', 'Seeded native migration failure', ?, ?)`,
);
insertFailedNativeMigration.run(
  "seed-e2e-gitlab-failed",
  "gitlab",
  "https://gitlab.example.com/api/v4",
  "platform/products/services",
  "payments-api",
  "e2e-target",
  "payments-api",
  startedAt,
  completedAt,
);
insertFailedNativeMigration.run(
  "seed-e2e-bitbucket-failed",
  "bitbucket-server",
  "https://bitbucket.example.com/rest/api/1.0",
  "PLATFORM",
  "payments-api",
  "e2e-target",
  "payments-api",
  startedAt,
  completedAt,
);

db.prepare(
  "UPDATE migrations SET batch_id='seed-e2e-batch-bitbucket', target_platform='ghes', target_profile_id='ghes', failure_reason=? WHERE id='seed-e2e-bitbucket-failed'",
).run(
  "Bundler will use /tmp temporarily.\nPermission denied @ rb_sysopen - /workspace/export.tar.gz (Errno::EACCES)\nfrom /opt/bbs-exporter/lib/bbs_exporter/archiver.rb",
);
const importStep = db.prepare(`INSERT INTO events (migration_id,event_type,payload,created_at)
  VALUES ('seed-e2e-bitbucket-failed', ?, ?, ?)`);
for (const [type, message] of [
  ["step", "Previous attempt"],
  ["restart", "Migration restarted"],
  ["step", "Starting Bitbucket Server export"],
] as const) {
  const payload = type === "restart" ? { message, previousState: "failed" } : { message };
  importStep.run(type, JSON.stringify(payload), startedAt);
}
db.close();
