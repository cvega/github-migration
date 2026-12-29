import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchDetail } from "$lib/server/application/migrations/batch-detail";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { saveTargetVisibility } from "$lib/server/core/target-visibility";
import * as targets from "$lib/server/core/targets";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { insertEvent } from "$lib/server/migrate/database/events";
import { saveApprovedMapping } from "$lib/server/migrate/database/identity-mappings.fixture";
import { getGhesImportJob } from "$lib/server/migrate/database/import-jobs";
import { getMigration, insertMigration } from "$lib/server/migrate/database/migrations";
import { seedMappingStop } from "$lib/server/migrate/database/saved-destination.fixture";
import { migrateStore } from "$lib/server/migrate/database/schema";
import {
  readVerification,
  saveVerificationHold,
} from "$lib/server/migrate/database/verification-hold";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import * as docker from "$lib/server/migrate/exporters/docker";
import { admittedPeople } from "$lib/server/migrate/ghes/archive-identities";
import { checkDecisions } from "$lib/server/migrate/ghes/grouped-check";
import { type GhesImportClient, runExporterGhesMigration } from "$lib/server/migrate/ghes/import";
import {
  cancel,
  drainQueue,
  enqueueOwnedBatch,
  recoverOrphans,
  restart,
} from "$lib/server/migrate/manager";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { recoverInterruptedMigrations } from "$lib/server/migrate/runs/startup-recovery";
import { profileStore } from "$lib/server/profile/database/schema";
import type { SourceProvider } from "$lib/source-provider";
import {
  DELETE as cancelRoute,
  GET as readRoute,
} from "../../../../routes/api/migrate/[id]/+server";
import { POST as archiveReview } from "../../../../routes/api/migrate/[id]/archive-review/+server";
import { GET as logRoute } from "../../../../routes/api/migrate/[id]/events/+server";
import { POST as restartRoute } from "../../../../routes/api/migrate/[id]/restart/+server";
import {
  POST as approveVerificationRoute,
  GET as readVerificationRoute,
} from "../../../../routes/api/migrate/[id]/verification/+server";
import { POST as adminProfileBatch } from "../../../../routes/api/migrate/batches/+server";
import { POST as previewBatch } from "../../../../routes/api/migrate/batches/preview/+server";
import { POST as operatorProfileBatch } from "../../../../routes/api/profile/[id]/+server";
import {
  actions as detailActions,
  load as detailPage,
} from "../../../../routes/migrate/[id]/+page.server";
import {
  actions as batchActions,
  load as batchPage,
} from "../../../../routes/migrate/batches/[id]/+page.server";
import { assignGrant, listGrants } from "./grants";
import {
  cancelOwnJob,
  configureOperatorJobPolicy,
  ownJobActions,
  resolveAssignedRepositories,
  restartOwnJob,
  submitOwnBatch,
} from "./jobs";
import { getVisibleDetail } from "./visible-events";
import { getVisibleJob, listVisibleJobs, visibleBatch, visibleDashboard } from "./visible-jobs";

const config = {
  BITBUCKET_CLOUD_SOURCE_TOKEN: "",
  BITBUCKET_CLOUD_SOURCE_WORKSPACE: "src",
  BITBUCKET_CLOUD_SOURCE_USERNAME: "test@example.invalid",
  BITBUCKET_SOURCE_USERNAME: "test@example.invalid",
  BITBUCKET_SOURCE_TOKEN: "local-fixture",
  BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
  GITHUB_CLOUD_SOURCE_TOKEN: "source",
  GITHUB_CLOUD_SOURCE_ORGS: "SRC",
  GITHUB_CLOUD_SOURCE_URL: "",
  GHEC_TARGET_URL: "https://api.github.com",
  GHEC_TARGET_ORGS: "dest,other",
  GHEC_TARGET_TOKEN: "target",
  GITLAB_SOURCE_USERNAME: "git",
  GITLAB_EXPORTER_IMAGE: "test",
  GITLAB_SOURCE_GROUPS: "SRC",
  GITLAB_SOURCE_URL: "https://gitlab.example",
  GITLAB_SOURCE_TOKEN: "gitlab",
  BITBUCKET_SOURCE_PROJECTS: "SRC",
  BITBUCKET_SOURCE_URL: "https://bitbucket.example",
  BITBUCKET_SOURCE_SSH_USERNAME: "ssh",
  BITBUCKET_SOURCE_SSH_PRIVATE_KEY: "-----BEGIN TEST KEY-----",
  BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256: "fake",
  ARCHIVE_DIR: "/archives",
  GHES_TARGET_ID: "enterprise",
  GHES_TARGET_ORGS: "dest",
  GHES_TARGET_URL: "https://ghes.example",
  GHES_TARGET_USERNAME: "admin",
  GHES_TARGET_TOKEN: "ghes",
  GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN TEST KEY-----",
  GHES_TARGET_SSH_HOST_KEY_SHA256: "fake",
  EXPORTER_ARCHIVE_VOLUME: "test",
  BITBUCKET_EXPORTER_IMAGE: "test",
};
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  Object.assign(process.env, config);
  initStore(":memory:", [authStore, profileStore, migrateStore]);
  for (const [id, role] of [
    ["alice", "operator"],
    ["bob", "operator"],
    ["admin", "admin"],
  ]) {
    getDb().run(
      `INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at)
      VALUES (?,?,'unused',?,'now','now')`,
      [id!, id!, role!],
    );
  }
  configureOperatorJobPolicy();
});
afterEach(() => {
  mock.restore();
  closeStore();
  for (const key of Object.keys(config)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function fixture(
  sourceProvider: SourceProvider = "github",
  targetProfileId = "ghec",
  namespace = "SRC",
) {
  const sourceApiUrl = resolveEffectiveSourceApiUrl({ sourceProvider });
  const grant = {
    sourceProvider,
    sourceApiUrl,
    namespace,
    targetProfileId,
    targetOrg: "dest",
    canMigrate: true,
  };
  for (const user of ["alice", "bob"]) assignGrant("admin", user, grant);
  getDb().run(
    `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
    VALUES ('profile',?,?,?,'completed','2026-01-01','2026-01-02')`,
    [sourceProvider, sourceApiUrl, namespace],
  );
  if (sourceProvider === "github") {
    getDb().run(
      `INSERT INTO profile_repos(run_id,name_with_owner,signals,created_at) VALUES ('profile','SRC/repo','{"isEmpty":false,"releaseAssetScanComplete":true,"branchRuleScanComplete":true}','now')`,
    );
  } else {
    getDb().run(
      `INSERT INTO profile_source_inventories(run_id, project_count, summary, fetched_at)
       VALUES ('profile', '{"kind":"exact","value":1}', '{}', 'now')`,
    );
    getDb().run(
      `INSERT INTO profile_source_inventory_projects(run_id,position,source_id,path,payload)
      VALUES ('profile',0,'1',?,'{}')`,
      [`${namespace}/repo`],
    );
  }
  const executor = getRegisteredMigrationExecutor({
    sourceApiUrl,
    sourceProvider,
    targetPlatform: targetProfileId === "ghec" ? "ghec" : "ghes",
  });
  const run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "failed",
    failureReason: "test worker result",
    completedAt: new Date().toISOString(),
  }));
  return {
    selection: { grantId: listGrants("alice")[0]!.id, repos: ["repo"] },
    grant,
    run,
    executor,
  };
}

test("resolves a whole selection across current assigned projects before enqueue", async () => {
  process.env.GITHUB_CLOUD_SOURCE_ORGS = "SRC,SECOND";
  const { selection, grant, run } = fixture();
  assignGrant("admin", "alice", { ...grant, namespace: "SECOND" });
  const second = listGrants("alice").find((g) => g.namespace === "SECOND")!;
  const db = getDb();
  db.run(
    `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
    VALUES ('second','github',?,'SECOND','completed','2026-01-01','2026-01-02')`,
    [grant.sourceApiUrl],
  );
  db.run(`INSERT INTO profile_repos(run_id,name_with_owner,signals,created_at)
    SELECT 'second','SECOND/second-service',signals,'now' FROM profile_repos WHERE run_id='profile'`);
  const groups = [selection, { grantId: second.id, repos: ["second-service"] }];
  const resolve = () => resolveAssignedRepositories("alice", groups);
  expect(resolve()).toMatchObject([
    { profileRunId: "profile", sourceRepo: "SRC/repo", targetOrg: "dest" },
    { profileRunId: "second", sourceRepo: "SECOND/second-service", targetOrg: "dest" },
  ]);
  const repos = Array.from({ length: 500 }, (_, index) => `service-${index}`);
  const addRepo = db.prepare(`INSERT INTO profile_repos(run_id,name_with_owner,signals,created_at)
    SELECT 'second',?,signals,'now' FROM profile_repos WHERE run_id='profile'`);
  for (const repo of repos) addRepo.run(`SECOND/${repo}`);
  const bulk = { grantId: second.id, repos };
  expect(resolveAssignedRepositories("alice", [bulk])).toHaveLength(500);
  expect(() => resolveAssignedRepositories("alice", [selection, bulk])).toThrow();
  expect(() => resolveAssignedRepositories("bob", groups)).toThrow();
  for (const repos of [["missing"], ["../second-service"], ["second-service", "second-service"]]) {
    expect(() =>
      resolveAssignedRepositories("alice", [selection, { grantId: second.id, repos }]),
    ).toThrow();
  }
  assignGrant("admin", "alice", { ...grant, namespace: "SECOND", targetOrg: "other" });
  const crossed = listGrants("alice").find((g) => g.targetOrg === "other")!;
  expect(() =>
    resolveAssignedRepositories("alice", [
      selection,
      { grantId: crossed.id, repos: ["second-service"] },
    ]),
  ).toThrow();
  const gitlabGrant = {
    ...grant,
    sourceProvider: "gitlab" as const,
    sourceApiUrl: resolveEffectiveSourceApiUrl({ sourceProvider: "gitlab" }),
  };
  assignGrant("admin", "alice", gitlabGrant);
  const gitlabId = listGrants("alice").find((g) => g.sourceProvider === "gitlab")!.id;
  db.run(
    `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
    VALUES ('gl','gitlab',?,'SRC','completed','2026-01-01','2026-01-02')`,
    [gitlabGrant.sourceApiUrl],
  );
  db.run(`INSERT INTO profile_source_inventories(run_id,project_count,summary,fetched_at)
    VALUES ('gl','{"kind":"exact","value":1}','{}','now')`);
  db.run(`INSERT INTO profile_source_inventory_projects(run_id,position,source_id,path,payload)
    VALUES ('gl',0,'1','SRC/gl-service','{}')`);
  const mixed = { grantId: gitlabId, repos: ["gl-service"] };
  expect(resolveAssignedRepositories("alice", [mixed])).toHaveLength(1);
  expect(() => resolveAssignedRepositories("alice", [selection, mixed])).toThrow();
  const response = await previewBatch({
    locals: { authEnabled: true, user: { id: "alice", role: "operator" } },
    request: new Request("http://localhost/api/migrate/batches/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projects: [selection, mixed] }),
    }),
  } as never);
  expect(response.status).toBe(403);
  db.run("UPDATE profile_runs SET completed_at=NULL WHERE id='second'");
  expect(resolve).toThrow();
  db.run("UPDATE profile_runs SET completed_at='2026-01-02' WHERE id='second'");
  db.run("UPDATE profile_repos SET warnings=1 WHERE run_id='second'");
  expect(resolve).toThrow();
  db.run("UPDATE profile_repos SET warnings=0 WHERE run_id='second'");
  db.run("UPDATE self_service_grants SET can_migrate=0 WHERE id=?", [second.id]);
  expect(resolve).toThrow();
  db.run("DELETE FROM self_service_grants WHERE id=?", [second.id]);
  expect(resolve).toThrow();
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
  expect(run).not.toHaveBeenCalled();
});

test("a saved GHEC grant cannot move to a different tenant", () => {
  const { selection, run } = fixture();
  process.env.GHEC_TARGET_URL = "https://api.tenant.ghe.com";
  expect(listGrants("alice")).toEqual([]);
  expect(() => submitOwnBatch("alice", selection)).toThrow();
  expect(run).not.toHaveBeenCalled();
});

test("Cloud operator dispatch requires the exact inventoried repository and current grant", async () => {
  process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "cloud";
  const { selection, run } = fixture("bitbucket-server", "ghec", "src");
  expect(() => submitOwnBatch("alice", { ...selection, repos: ["other"] })).toThrow();
  expect(() => submitOwnBatch("alice", { ...selection, repos: ["Repo"] })).toThrow();
  submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
  process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "neighbor";
  expect(() => submitOwnBatch("alice", selection)).toThrow();
});

test("owned actions exclude a manual-only GHES import from restart", async () => {
  const { selection } = fixture("bitbucket-server", "enterprise");
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  expect(ownJobActions("alice", id!).canRestart).toBe(true);
  getDb().run(
    `INSERT INTO ghes_import_jobs (id, migration_id, phase, ghes_import_id, created_at, updated_at)
    VALUES ('job', ?, 'importing', 'saved-guid', 'now', 'now')`,
    [id!],
  );
  expect(ownJobActions("alice", id!).canRestart).toBe(false);
});

test("shows a held queue reason without disclosing another route to operators", async () => {
  const { selection, run } = fixture("bitbucket-server", "enterprise");
  const db = getDb();
  db.run(`INSERT INTO migrations (id, source_provider, source_api_url, source_org, source_repo, target_platform, target_profile_id, target_api_url, target_org, target_repo, state, started_at)
    VALUES ('private-blocker', 'bitbucket-server', 'https://other.example', 'other', 'private', 'ghes', 'enterprise', 'https://ghes.example/api/v3', 'dest', 'private', 'reconciliation_required', 'now')`);
  db.run(`INSERT INTO ghes_import_jobs (id, migration_id, phase, created_at, updated_at)
    VALUES ('job', 'private-blocker', 'importing', 'now', 'now')`);
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  try {
    const params = { id };
    const scoped = await detailPage({
      params,
      locals: { user: { id: "alice", role: "operator" } },
    } as never);
    expect(scoped).toMatchObject({ waitingForReview: true });
    expect(JSON.stringify(scoped)).not.toContain("private-blocker");
    expect(
      await detailPage({ params, locals: { user: { id: "admin", role: "admin" } } } as never),
    ).toMatchObject({ blockers: ["private-blocker"] });
    expect(run).not.toHaveBeenCalled();
  } finally {
    cancel(id!);
  }
});

test.each(["admin", "operator"] as const)(
  "%s batch submission saves the grouping opt-out",
  async (role) => {
    const { selection, run } = fixture("bitbucket-server", "enterprise");
    const scoped = role === "operator";
    const body = scoped
      ? selection
      : {
          profileRunId: "profile",
          items: [{ sourceRepo: "SRC/repo", targetRepo: "renamed" }],
          targetProfileId: "enterprise",
          targetOrg: "dest",
        };
    spyOn(globalThis, "fetch").mockImplementation((async (url) =>
      Response.json(
        String(url).endsWith("/user") ? { site_admin: true } : { login: "dest" },
      )) as typeof fetch);
    const response = await (scoped ? operatorProfileBatch : adminProfileBatch)({
      params: { id: "profile" },
      locals: { user: { id: scoped ? "alice" : "admin", role } },
      request: new Request("https://fixture.invalid", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, groupRepositories: false }),
      }),
    } as never);
    const result = await response.json();
    expect(typeof result.id).toBe("string");
    expect(response.status).toBe(201);
    expect(
      visibleBatch("alice", result.id, { page: 1, limit: 10 })?.summary.groupRepositories,
    ).toBe(false);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0].targetRepo).toBe(scoped ? "repo" : "renamed");
  },
);

test.each(["admin", "operator"] as const)(
  "%s cannot admit a partial batch with a flagged, unanalyzed repo",
  async (role) => {
    const { run, selection } = fixture();
    getDb().run(
      "INSERT INTO profile_repos(run_id,name_with_owner,warnings,created_at) VALUES ('profile','SRC/flagged',1,'now')",
    );
    const scoped = role === "operator";
    const body = scoped
      ? { grantId: selection.grantId, repos: ["repo", "flagged"] }
      : {
          profileRunId: "profile",
          repos: ["SRC/repo", "SRC/flagged"],
          targetProfileId: "ghec",
          targetOrg: "dest",
        };
    const response = await (scoped ? operatorProfileBatch : adminProfileBatch)({
      params: { id: "profile" },
      locals: { user: { id: scoped ? "alice" : "admin", role } },
      request: new Request("https://fixture.invalid", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    } as never);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Repository 'SRC/flagged' requires successful Git analysis",
    });
    expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
    expect(run).not.toHaveBeenCalled();
  },
);

test.each([
  ["github", "ghec"],
  ["gitlab", "ghec"],
  ["bitbucket-server", "ghec"],
  ["bitbucket-server", "enterprise"],
] as const)(
  "dispatches and restarts %s -> %s using only the owned server route",
  async (source, target) => {
    const { selection, run, grant } = fixture(source, target);
    const profile = requireMigrationTargetProfile(target);
    saveTargetVisibility(profile, ["private"], "private");
    const {
      batchId,
      jobIds: [id],
    } = submitOwnBatch("alice", { ...selection, groupRepositories: false });
    expect(visibleBatch("alice", batchId, { page: 1, limit: 10 })?.summary.groupRepositories).toBe(
      target === "enterprise" ? false : undefined,
    );
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toMatchObject({
      sourceProvider: source,
      sourceRepo: "SRC/repo",
      targetOrg: "dest",
      targetRepo: "repo",
      sourceApiUrl: grant.sourceApiUrl,
      targetProfileId: target,
    });
    expect(run.mock.calls[0]![0].targetRepoVisibility).toBe("private");
    expect(getMigration(id!)?.ownerUserId).toBe("alice");
    expect(ownJobActions("alice", id!).canRestart).toBe(true);
    expect(getVisibleJob("bob", id!)).toMatchObject({ id, batchId, state: "failed" });
    expect(ownJobActions("bob", id!).canRestart).toBe(false);
    expect(cancelOwnJob("bob", id!)).toBe(false);
    expect(() => restartOwnJob("bob", id!)).toThrow();
    saveTargetVisibility(profile, ["private", "public"], "public");
    restartOwnJob("alice", id!);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0].targetRepoVisibility).toBe("private");
    expect(getVisibleDetail("alice", id!)?.events).toMatchObject([{ eventType: "restart" }]);
    saveTargetVisibility(profile, ["internal"], "internal");
    restartOwnJob("alice", id!);
    await Bun.sleep(0);
    expect(run.mock.calls[2]![0].targetRepoVisibility).toBe("internal");
    expect(() => restartOwnJob("alice", id!, "public")).toThrow(/allowed/);
    saveTargetVisibility(profile, ["internal", "public"], "internal");
    restartOwnJob("alice", id!, "public");
    await Bun.sleep(0);
    expect(run.mock.calls[3]![0].targetRepoVisibility).toBe("public");
  },
);

test("late invalid selection rolls back the entire batch; rejects overrides and lookalikes", () => {
  const { selection, run } = fixture();
  for (const repos of [["repo", "missing"], ["repo", "REPO"], ["Repo"], ["../repo"], []]) {
    expect(() => submitOwnBatch("alice", { ...selection, repos })).toThrow();
  }
  for (const key of [
    "ownerUserId",
    "targetOrg",
    "sourceApiUrl",
    "targetProfileId",
    "sourceToken",
    "items",
    "options",
  ]) {
    expect(() => submitOwnBatch("alice", { ...selection, [key]: "override" })).toThrow();
  }
  expect(getDb().query("SELECT COUNT(*) AS n FROM migrations").get()).toEqual({ n: 0 });
  expect(getDb().query("SELECT COUNT(*) AS n FROM migration_batch_items").get()).toEqual({ n: 0 });
  expect(run).not.toHaveBeenCalled();
});

test("dispatch and restart use the chosen pair, never a sibling permission or another user's route", async () => {
  const { grant, run } = fixture();
  assignGrant("admin", "alice", { ...grant, targetOrg: "other" });
  const other = listGrants("alice").find((g) => g.targetOrg === "other")!;
  expect(() => submitOwnBatch("bob", { grantId: other.id, repos: ["repo"] })).toThrow();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", { grantId: other.id, repos: ["repo"] });
  await Bun.sleep(0);
  expect(run.mock.calls[0]![0]).toMatchObject({ targetOrg: "other", targetProfileId: "ghec" });
  expect(getVisibleJob("bob", id!)).toBeNull();
  expect(ownJobActions("alice", id!).canRestart).toBe(true);
  getDb().run("DELETE FROM self_service_grants WHERE id=?", [other.id]);
  expect(ownJobActions("alice", id!).canRestart).toBe(false);
  expect(() => restartOwnJob("alice", id!)).toThrow();
  expect(run).toHaveBeenCalledTimes(1);
});

test("authorized colleagues see progress but not provider diagnostics or signed log links", async () => {
  const { selection } = fixture();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  const base = {
    migrationId: id!,
    createdAt: "2026-01-02T00:00:00Z",
    phase: "IMPORTING_GIT" as const,
  };
  const diagnostic = "private-provider-detail";
  const current = {
    timestamp: base.createdAt,
    phase: base.phase,
    migrationState: diagnostic,
    failureReason: diagnostic,
    migrationLogUrl: diagnostic,
    warningsCount: 1,
    repoExists: true,
    countsAuthoritative: true,
    repoSize: 20,
    commits: 5,
    branches: 1,
    tags: 0,
    issues: 3,
    pullRequests: 2,
    releases: 0,
    elapsed: 8,
  };
  const progress = {
    current,
    previous: current,
    deltaCommits: 2,
    deltaBranches: 0,
    deltaTags: 0,
    deltaIssues: 1,
    deltaPRs: 0,
    deltaReleases: 0,
    deltaSize: 2,
    commitsPerMin: 1,
    issuesPerMin: 1,
  };
  insertEvent({ ...base, eventType: "snapshot", payload: { progress, sourceCounts: null } });
  insertEvent({
    ...base,
    eventType: "complete",
    payload: { progress, sourceCounts: null, elapsed: 8 },
  });
  insertEvent({ ...base, eventType: "failure", payload: { error: diagnostic } });
  insertEvent({ ...base, eventType: "milestone", payload: { message: diagnostic } });
  const events = getVisibleDetail("bob", id!)?.events;
  expect(events?.map((e) => e.eventType)).toEqual(["snapshot", "complete", "failure", "milestone"]);
  expect(events?.[0]?.payload).toMatchObject({
    progress: { current: { issues: 3 }, previous: { commits: 5 }, deltaIssues: 1 },
  });
  expect(JSON.stringify(events)).not.toContain(diagnostic);
});

test.each([
  ["revoked", "DELETE FROM self_service_grants WHERE user_id='alice'"],
  ["target changed", "UPDATE self_service_routes SET target_org='other'"],
  [
    "inventory replaced",
    `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
    VALUES ('new','github','https://api.github.com','SRC','completed','2026-02-01','2026-02-02')`,
  ],
  ["user disabled", "UPDATE app_users SET is_active=0 WHERE id='alice'"],
])("%s between queue claim and execution prevents dispatch and restart", async (_label, change) => {
  const { selection, run } = fixture();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  getDb().run(change!);
  await Bun.sleep(0);
  expect(run).not.toHaveBeenCalled();
  expect(getMigration(id!)?.state).toBe("failed");
  expect(ownJobActions("alice", id!).canRestart).toBe(false);
  expect(!!getVisibleJob("alice", id!)).toBe(_label === "inventory replaced");
  expect(() => restart(id!, {})).toThrow(); // global restart cannot launder ownership
});

test("cancel and restart require ownership and migration permission; admins may stop revoked jobs", async () => {
  const { selection, run } = fixture();
  // Occupy the worker pool so the two jobs stay queued.
  for (let i = 0; i < 10; i++)
    getDb().run(
      `INSERT INTO migrations
    (id,source_api_url,source_org,source_repo,target_org,target_repo,state,started_at)
    VALUES (?,'https://api.github.com','SRC','a','dest','a','running','now')`,
      [`admin-${i}`],
    );
  const {
    jobIds: [a],
  } = submitOwnBatch("alice", selection);
  const {
    jobIds: [b],
  } = submitOwnBatch("alice", selection);
  expect(cancelOwnJob("bob", a!)).toBe(false);
  expect(cancelOwnJob("alice", a!)).toBe(true);
  expect(getMigration(a!)?.state).toBe("cancelled");
  getDb().run("UPDATE self_service_grants SET can_migrate=0 WHERE user_id='alice'");
  expect(() => submitOwnBatch("alice", selection)).toThrow();
  expect(() => restartOwnJob("alice", a!)).toThrow();
  expect(cancelOwnJob("alice", b!)).toBe(false);
  expect(cancel(b!)).toBe(true);
  expect(run).not.toHaveBeenCalled();
});

test("startup recovery quarantines an owned checkpoint after revocation", async () => {
  const { selection, executor } = fixture();
  const resume = spyOn(executor, "resume");
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  getDb().run("UPDATE migrations SET state='running', github_migration_id='remote' WHERE id=?", [
    id!,
  ]);
  getDb().run("DELETE FROM self_service_grants WHERE user_id='alice'");
  recoverOrphans();
  await Bun.sleep(0);
  expect(resume).not.toHaveBeenCalled();
  expect(getMigration(id!)?.state).toBe("reconciliation_required");
});

test("current pairs, not ownership, bound search, logs, counts and mixed-batch pages", async () => {
  const { selection } = fixture();
  const {
    batchId,
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  const base = getMigration(id!)!;
  const paging = { page: 1, limit: 10 };
  const admin = {
    ...base,
    id: "admin-job",
    ownerUserId: undefined,
    sourceRepo: "old",
    targetRepo: "renamed",
  };
  insertMigration(admin);
  for (const [index, change] of [
    { targetOrg: "other" },
    { targetOrg: "Dest" },
    { sourceOrg: "src" },
    { sourceProvider: "gitlab" as const },
    { targetProfileId: "different" },
    { targetPlatform: "ghes" as const },
    { sourceApiUrl: "https://source.example/api/v3" },
    { targetApiUrl: "https://target.example/api/v3" },
  ].entries()) {
    insertMigration({ ...base, id: `private-${index}`, sourceRepo: `private-${index}`, ...change });
    expect(getVisibleDetail("bob", `private-${index}`)).toBeNull();
  }
  insertEvent({
    migrationId: admin.id,
    eventType: "step",
    phase: "EXPORTING",
    payload: { message: "sensitive provider data", executorPhase: "mapping" },
    createdAt: "now",
  });
  insertEvent({
    migrationId: "private-0",
    eventType: "banner",
    phase: null,
    payload: { message: "private event" },
    createdAt: "now",
  });
  expect(getVisibleJob("bob", admin.id)).toMatchObject({
    targetRepo: "renamed",
    requestOptions: null,
  });
  expect(getVisibleDetail("bob", admin.id)?.events).toMatchObject([
    {
      migrationId: "admin-job",
      phase: "EXPORTING",
      payload: { message: "mapping", executorPhase: "mapping" },
    },
  ]);
  expect(ownJobActions("bob", id!)).toEqual({ canRestart: false, canCancel: false });
  expect(listVisibleJobs("bob")).toHaveLength(2);
  const dashboard = visibleDashboard("bob", "", paging, 1);
  expect(dashboard.migrations.total).toBe(2);
  expect(dashboard.stateCounts?.failed).toBe(2);
  expect(dashboard.batches.data[0]?.totalCount).toBe(2);
  expect(visibleDashboard("bob", "private", paging, 1)).toMatchObject({
    migrations: { total: 0 },
    batches: { total: 0 },
  });
  expect(visibleDashboard("bob", "sensitive", paging, 1).migrations.total).toBe(0);
  expect(visibleDashboard("bob", "renamed", paging, 1)).toMatchObject({
    migrations: { total: 1 },
    batches: { data: [{ totalCount: 2 }] },
  });
  expect(visibleBatch("bob", batchId, { page: 2, limit: 1 })).toMatchObject({
    summary: { totalCount: 2, failedCount: 2 },
    migrations: { total: 2, data: [{ id }] },
  });
  expect(visibleBatch("bob", batchId, paging)?.migrations.data.map((job) => job.id)).toEqual([
    admin.id,
    id!,
  ]);
  getDb().run("UPDATE migrations SET warnings_count='unreadable' WHERE id=?", [admin.id]);
  for (const view of [visibleBatch("bob", batchId, paging), visibleDashboard("bob", "", paging, 1)])
    expect(view?.migrations).toMatchObject({ total: 2, totalPages: 1, data: [{ id }] });
  getDb().run("DELETE FROM self_service_grants WHERE user_id='bob'");
  expect(getVisibleDetail("bob", admin.id)).toBeNull();
  expect(listVisibleJobs("bob")).toHaveLength(0);
  expect(visibleBatch("bob", batchId, paging)).toBeNull();
});

test("operator endpoints read another's job without streaming or permitting changes", async () => {
  const { selection } = fixture();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  insertEvent({
    migrationId: id!,
    eventType: "banner",
    phase: null,
    payload: { message: "raw remote diagnostics" },
    createdAt: "now",
  });
  const event = (user: string, body = {}) =>
    ({
      locals: { user: { id: user, role: "operator" } },
      params: { id },
      url: new URL("http://localhost/events?download=1"),
      request: new Request("http://localhost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    }) as never;
  expect((await readRoute(event("bob"))).status).toBe(200);
  const log = await logRoute(event("bob"));
  expect(log.headers.get("content-type")).toContain("ndjson");
  expect(await log.text()).not.toContain("raw remote diagnostics");
  expect((await cancelRoute(event("bob"))).status).toBe(404);
  expect((await restartRoute(event("bob"))).status).toBe(404);
  expect((await restartRoute(event("alice", { targetOrg: "other" }))).status).toBe(400);
  expect((await restartRoute(event("alice"))).status).toBe(200);
  await Bun.sleep(0);
  getDb().run("DELETE FROM self_service_grants WHERE user_id IN ('alice','bob')");
  expect((await logRoute(event("bob"))).status).toBe(404);
  expect((await readRoute(event("bob"))).status).toBe(404);
  expect((await restartRoute(event("alice"))).status).toBe(404);
  expect(getMigration(id!)?.state).toBe("failed");
  getDb().run("UPDATE migrations SET state='queued' WHERE id=?", [id!]);
  expect((await cancelRoute(event("alice"))).status).toBe(404);
  expect(getMigration(id!)?.state).toBe("queued");
});

test("colleagues see known executor steps, phase changes and restarts in fixed wording", async () => {
  const { selection } = fixture();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  const base = { migrationId: id!, createdAt: "2026-01-02T00:00:00Z", phase: null };
  insertEvent({
    ...base,
    eventType: "step",
    payload: { message: "private", executorPhase: "archive_ready" },
  });
  insertEvent({
    ...base,
    eventType: "step",
    payload: { message: "private", executorPhase: "exporting" },
  });
  insertEvent({ ...base, eventType: "step", payload: { message: "private" } });
  insertEvent({
    ...base,
    eventType: "phase_change",
    phase: "EXPORTING",
    payload: { from: "QUEUED", to: "EXPORTING" },
  });
  insertEvent({ ...base, eventType: "banner", payload: { message: "private" } });
  const events = getVisibleDetail("bob", id!)?.events ?? [];
  expect(
    events.slice(-5).map(({ eventType, phase, payload }) => ({ eventType, phase, payload })),
  ).toEqual([
    {
      eventType: "step",
      phase: null,
      payload: { executorPhase: "archive_ready", message: "archive ready" },
    },
    { eventType: "step", phase: null, payload: { message: "Migration step recorded" } },
    { eventType: "step", phase: null, payload: { message: "Migration step recorded" } },
    { eventType: "phase_change", phase: "EXPORTING", payload: { from: "QUEUED", to: "EXPORTING" } },
    { eventType: "banner", phase: null, payload: { message: "Migration update" } },
  ]);
});

function submitOwnedImport(provider: SourceProvider, additionalRepos = ["next"]) {
  const { selection, run } = fixture(provider, "enterprise");
  for (const [i, repo] of additionalRepos.entries())
    getDb().run(
      `INSERT INTO profile_source_inventory_projects(run_id,position,source_id,path,payload)
      VALUES ('profile',?,?,?,'{}')`,
      [i + 1, String(i + 2), `SRC/${repo}`],
    );
  getDb().run("UPDATE profile_source_inventory_projects SET payload = ?", [
    JSON.stringify({ repositorySizeBytes: { kind: "exact", value: 1024 } }),
  ]);
  const batch = submitOwnBatch("alice", {
    ...selection,
    repos: ["repo", ...additionalRepos],
    groupRepositories: true,
  });
  return { batch, run };
}

test.each(["bitbucket-server", "gitlab"] as const)(
  "packs two assigned %s repositories into one owned GHES import",
  async (provider) => {
    const { batch, run } = submitOwnedImport(provider);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0].claims?.map((c) => c.id)).toEqual(batch.jobIds);
    expect(batch.jobIds.map((id) => getMigration(id)?.ownerUserId)).toEqual(["alice", "alice"]);
  },
);

const verificationGuid = "verified-import-guid";

function verificationFixture(mode: "group" | "single" | "one-member group" = "group") {
  process.env.BITBUCKET_SOURCE_PROJECTS = "SRC,ZSECOND";
  const { grant, selection, run } = fixture("bitbucket-server", "enterprise");
  const db = getDb();
  db.run(`INSERT INTO migrations(id,source_api_url,source_org,source_repo,target_org,target_repo,target_platform,state,started_at)
    VALUES ('blocker','https://bitbucket.example','SRC','busy','dest','busy','ghes','running','now')`);
  const projects = [selection];
  if (mode === "group") {
    for (const id of ["alice", "bob"]) assignGrant("admin", id, { ...grant, namespace: "ZSECOND" });
    db.run(
      `INSERT INTO profile_runs(id,source_provider,source_api_url,org,state,started_at,completed_at)
      VALUES ('second','bitbucket-server',?,'ZSECOND','completed','2026-01-01','2026-01-02')`,
      [grant.sourceApiUrl],
    );
    db.run(`INSERT INTO profile_source_inventories(run_id, project_count, summary, fetched_at)
      VALUES ('second','{"kind":"exact","value":1}','{}','now')`);
    db.run(`INSERT INTO profile_source_inventory_projects(run_id,position,source_id,path,payload)
      VALUES ('second',0,'2','ZSECOND/hidden-sibling','{}')`);
    projects.push({
      grantId: listGrants("alice").find((g) => g.namespace === "ZSECOND")!.id,
      repos: ["hidden-sibling"],
    });
  }
  db.run("UPDATE profile_source_inventory_projects SET payload=?", [
    JSON.stringify({ repositorySizeBytes: { kind: "exact", value: 1024 } }),
  ]);
  const requests = resolveAssignedRepositories("alice", projects).map((request) => ({
    ...request,
    holdForVerification: true,
  }));
  const { batchId, jobIds } = enqueueOwnedBatch("alice", requests, mode !== "single");
  const leader = jobIds[0]!;
  db.run("UPDATE migrations SET state='pending' WHERE batch_id=?", [batchId]);
  db.run(
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,slot_attempt,
    archive_path,archive_sha256,verification_mapping_sha256,created_at,updated_at)
    VALUES ('verification-job',?,'auditing',?,'attempt',?,'archive-sha','mapping-sha','now','now')`,
    [leader, verificationGuid, join(tmpdir(), `verification-${crypto.randomUUID()}`)],
  );
  const config = getGhesTargetConnectionConfig("enterprise");
  const members = jobIds.map((id) => getMigration(id)!);
  const grants = members.map((member) => ({
    migrationId: member.id,
    sourceApiUrl: member.sourceApiUrl,
    sourceRepository: "https://bitbucket.example",
    sourcePath: `${member.sourceOrg}/${member.sourceRepo}`,
    sourceTeam: "developers",
    targetApiUrl: member.targetApiUrl,
    targetOrg: member.targetOrg,
    targetRepo: member.targetRepo,
    targetTeam: `team-${member.targetRepo}`,
    decision: "map" as const,
    permission: "push" as const,
  }));
  saveVerificationHold(
    getGhesImportJob("verification-job")!,
    "attempt",
    config,
    "/remote",
    members,
    grants,
  );
  return { batchId, jobIds, leader, run, config, token: readVerification(leader)!.token };
}

function verificationLocals(actor: "alice" | "bob" | "admin" | null) {
  return {
    authEnabled: true,
    ...(actor && { user: { id: actor, role: actor === "admin" ? "admin" : "operator" } }),
  } as App.Locals;
}

function verificationPost(
  id: string,
  actor: Parameters<typeof verificationLocals>[0],
  token: string,
) {
  return approveVerificationRoute({
    params: { id },
    locals: verificationLocals(actor),
    request: new Request("http://localhost", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    }),
  } as never);
}

const secondGrant = `WHERE user_id='alice' AND route_id IN
  (SELECT id FROM self_service_routes WHERE namespace='ZSECOND')`;

test("verification GET and pages keep a partially visible import scoped without offering unlock", async () => {
  const { batchId, leader, jobIds, token, run } = verificationFixture();
  const get = async (actor: Parameters<typeof verificationLocals>[0], id = leader) =>
    (
      await readVerificationRoute({ params: { id }, locals: verificationLocals(actor) } as never)
    ).json();
  const batch = () =>
    batchPage({
      params: { id: batchId },
      url: new URL("http://localhost"),
      locals: verificationLocals("alice"),
    } as never);
  expect(await batch()).toMatchObject({ verificationReviews: { [leader]: { token } } });
  expect(await get("alice")).toMatchObject({
    token,
    target: { repositories: ["repo", "hidden-sibling"] },
    pendingGrants: [
      { repository: "repo", team: "team-repo" },
      { repository: "hidden-sibling", team: "team-hidden-sibling" },
    ],
  });
  expect(await get("bob")).toMatchObject({ token: null });
  await expect(verificationPost(leader, "bob", token)).rejects.toMatchObject({ status: 409 });
  // Promotion revokes the operator session. A request already in flight still has its old role.
  getDb().run("UPDATE app_users SET role='admin' WHERE id='bob'");
  await expect(verificationPost(leader, "bob", token)).rejects.toMatchObject({ status: 409 });
  await expect(verificationPost(leader, null, token)).rejects.toMatchObject({ status: 401 });
  await expect(get(null)).rejects.toMatchObject({ status: 401 });

  getDb().run(`UPDATE self_service_grants SET can_migrate=0 ${secondGrant}`);
  expect(await get("alice")).toMatchObject({
    token: null,
    target: { repositories: ["repo", "hidden-sibling"] },
  });
  await expect(verificationPost(leader, "alice", token)).rejects.toMatchObject({ status: 409 });

  getDb().run(`DELETE FROM self_service_grants ${secondGrant}`);
  const visible = await get("alice");
  expect(visible).toMatchObject({
    token: null,
    target: { repositories: ["repo"] },
    pendingGrants: [{ team: "team-repo" }],
  });
  const detail = await detailPage({
    params: { id: leader },
    locals: verificationLocals("alice"),
  } as never);
  for (const data of [visible, await batch(), detail])
    expect(JSON.stringify(data)).not.toContain("hidden-sibling");
  await expect(get("alice", jobIds[1]!)).rejects.toMatchObject({ status: 404 });
  await expect(verificationPost(leader, "alice", token)).rejects.toMatchObject({ status: 409 });
  expect(readVerification(leader)?.approval).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

test.each([
  { mode: "group", actor: "alice", revoke: "none" },
  { mode: "one-member group", actor: "alice", revoke: "none" },
  { mode: "single", actor: "alice", revoke: "none" },
  { mode: "group", actor: "admin", revoke: "none" },
  { mode: "group", actor: "alice", revoke: "before dispatch" },
  { mode: "group", actor: "alice", revoke: "after connect" },
  { mode: "group", actor: "alice", revoke: "disable after connect" },
  { mode: "group", actor: "admin", revoke: "demote after connect" },
] as const)(
  "verification dispatch for $mode as $actor, revocation $revoke",
  async ({ mode, actor, revoke }) => {
    const { batchId, jobIds, leader, run, config, token } = verificationFixture(mode);
    const revokeSibling = () => getDb().run(`DELETE FROM self_service_grants ${secondGrant}`);
    const connect = mock(async () => {
      if (revoke === "after connect") revokeSibling();
      if (revoke === "disable after connect")
        getDb().run("UPDATE app_users SET is_active=0 WHERE id='alice'");
      if (revoke === "demote after connect")
        getDb().run("UPDATE app_users SET role='operator' WHERE id='admin'");
    });
    const unlock = mock(async (_guid: string) => ({ stdout: "", stderr: "" }));
    const unexpectedCommand = () => {
      throw new Error("Verification must only unlock the saved import");
    };
    const grantFetch = mock(async (url: string, request: RequestInit) =>
      request.method === "PUT"
        ? new Response(null, { status: 204 })
        : Response.json({
            full_name: `dest/${url.split("/").at(-1)}`,
            role_name: "write",
            permissions: { admin: false, maintain: false, push: true, triage: false, pull: true },
          }),
    );
    run.mockImplementation((options) =>
      runExporterGhesMigration(options, {
        provider: "bitbucket-server",
        displayName: "Bitbucket",
        getConfig: () => config,
        assertSource: () => {},
        createWorker: unexpectedCommand,
        createSshClient: () =>
          ({
            connect,
            unlock,
            prepare: unexpectedCommand,
            map: unexpectedCommand,
            import: unexpectedCommand,
            disconnect: () => {},
            removeArchive: async () => ({ stdout: "", stderr: "" }),
          }) as unknown as GhesImportClient,
        grantFetch,
        fetchTargetCounts: async () => ({
          commits: 0,
          branches: 0,
          tags: 0,
          issues: 0,
          pullRequests: 0,
          releases: 0,
        }),
        wait: async () => {},
      }),
    );
    const page = await batchPage({
      params: { id: batchId },
      url: new URL("http://localhost"),
      locals: verificationLocals(actor),
    } as never);
    expect(page).toMatchObject({ verificationReviews: { [leader]: { token } } });
    const post = () => verificationPost(jobIds.at(-1)!, actor, token);
    expect((await post()).status).toBe(202);
    await expect(post()).rejects.toMatchObject({ status: 409 });
    expect(
      listAuditEvents().filter((e) => e.action === "migration.verification.approved"),
    ).toMatchObject([{ actorUsername: actor, resourceId: leader }]);
    if (revoke === "before dispatch") revokeSibling();
    getDb().run("DELETE FROM migrations WHERE id='blocker'");
    drainQueue();
    await Bun.sleep(0);
    if (revoke !== "before dispatch") {
      expect(run.mock.calls[0]?.[0].claims?.map((claim) => claim.id)).toEqual(jobIds);
      const execution = run.mock.results[0];
      if (execution?.type === "return") await execution.value;
      await Bun.sleep(0);
    } else {
      expect(run).not.toHaveBeenCalled();
    }
    expect(connect).toHaveBeenCalledTimes(revoke === "before dispatch" ? 0 : 1);
    if (revoke !== "none") {
      expect(unlock).not.toHaveBeenCalled();
      expect(grantFetch).not.toHaveBeenCalled();
      expect(readVerification(leader)?.row.verification_unlock_claimed_at).toBeNull();
    } else {
      expect(unlock.mock.calls).toEqual([[verificationGuid]]);
      expect(grantFetch).toHaveBeenCalledTimes(jobIds.length * 2);
      expect(readVerification(leader)?.row.verification_unlock_claimed_at).toEqual(
        expect.any(String),
      );
    }
    expect(jobIds.map((id) => getMigration(id)?.state)).toEqual(
      jobIds.map(() => (revoke === "none" ? "succeeded" : "awaiting_verification")),
    );
    expect(jobIds.some((id) => activeMigrationRuns.hasClaim(id))).toBe(false);
  },
);

test.each([
  ["revoked", "UPDATE self_service_grants SET can_migrate=0 WHERE user_id='alice'"],
  [
    "second repository removed from the profile",
    "DELETE FROM profile_source_inventory_projects WHERE path='SRC/next'",
  ],
  ["mixed owner", "UPDATE migrations SET owner_user_id='bob' WHERE source_repo='next'"],
  [
    "forged repository",
    "UPDATE migrations SET source_repo='repo',target_repo='repo' WHERE source_repo='next'",
  ],
  ["partial membership", "DELETE FROM migration_batch_items WHERE source_repo='next'"],
  ["forged batch", "UPDATE migration_batch_items SET batch_id='other'"],
])("recovery refuses an owned import with %s", async (_, change) => {
  const db = getDb();
  db.run(`INSERT INTO migrations(id,source_api_url,source_org,source_repo,target_org,target_repo,target_platform,state,started_at)
    VALUES ('blocker','https://gitlab.example','SRC','busy','dest','busy','ghes','running','now')`);
  const { batch, run } = submitOwnedImport("bitbucket-server");
  expect(batch.jobIds.map((id) => getMigration(id)?.state)).toEqual(["queued", "queued"]);
  db.run(change!);
  db.run("DELETE FROM migrations WHERE id='blocker'");
  recoverOrphans();
  await Bun.sleep(0);
  expect(run).not.toHaveBeenCalled();
  expect(batch.jobIds.map((id) => getMigration(id)?.state)).toEqual(["failed", "failed"]);
});

test("a revoked claimed import retains its appliance checkpoint and stops every member for review", async () => {
  const { batch, run } = submitOwnedImport("bitbucket-server");
  const db = getDb();
  db.run("DELETE FROM self_service_grants WHERE user_id='alice'");
  db.run(
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,created_at,updated_at)
    VALUES ('job',?,'importing','guid','now','now')`,
    [batch.jobIds[0]!],
  );
  await Bun.sleep(0);
  expect(run).not.toHaveBeenCalled();
  expect(batch.jobIds.map((id) => getMigration(id)?.state)).toEqual([
    "reconciliation_required",
    "reconciliation_required",
  ]);
  expect(
    db.query("SELECT phase,ghes_import_id FROM ghes_import_jobs WHERE id='job'").get(),
  ).toEqual({ phase: "importing", ghes_import_id: "guid" });
});

test("owned import results require the complete admitted group and current assignments", async () => {
  const { batch } = submitOwnedImport("gitlab");
  await Bun.sleep(0);
  const db = getDb();
  const page = (id = "alice") =>
    batchDetail(batch.batchId, new URLSearchParams("limit=1"), {
      authEnabled: true,
      user: { id, role: "operator" },
    } as App.Locals);
  db.run("UPDATE migrations SET state='failed', failure_reason='private-diagnostic'");
  const card = page().imports?.[0];
  expect(card?.repositories.map((r) => r.source)).toEqual(["SRC/repo", "SRC/next"]);
  expect(card?.status).toBe("Failed");
  expect(card?.actions?.canRestart).toBe(true);
  expect(JSON.stringify(page())).not.toContain("private-diagnostic");
  expect(JSON.stringify(page())).not.toContain("ghes.example");
  expect(JSON.stringify(page())).not.toContain("gitlab.example");
  expect(page("bob").imports).toBeUndefined();
  db.run(
    "INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,archive_path,failure_reason,created_at,updated_at) VALUES ('job',?,'mapping_review','private-guid','private-path','private-diagnostic','now','now')",
    [batch.jobIds[0]!],
  );
  db.run("UPDATE migrations SET state='reconciliation_required'");
  seedMappingStop(batch.jobIds[0]!, "private-guid");
  expect(page().imports?.[0]).toMatchObject({
    status: "Needs review",
    steps: { Map: "Needs review" },
  });
  expect(JSON.stringify(page())).not.toContain("private-");
  db.run("UPDATE ghes_import_jobs SET phase='importing'");
  expect(page().imports?.[0]?.status).toBe("Needs an administrator");
  db.run("UPDATE migrations SET state='running'");
  expect(page().imports?.[0]?.steps.Import).toBe("Running");
  db.run("UPDATE migrations SET state='failed'");
  db.run("UPDATE ghes_import_jobs SET phase='transferring', ghes_import_id=NULL");
  expect(page().imports?.[0]?.status).toBe("Needs an administrator");
  expect(JSON.stringify(page())).not.toContain("private-");
  db.run("UPDATE ghes_import_jobs SET phase='failed', ghes_import_id=NULL");
  db.run("UPDATE migration_batch_items SET archive_missing=0");
  db.run(
    "UPDATE migration_batch_items SET archive_missing=1,archive_problem='private-detail' WHERE source_repo='next'",
  );
  expect(page().imports?.[0]).toMatchObject({
    status: "Failed",
    steps: { Check: "Failed" },
    repositories: [{ status: "In export" }, { status: "Missing from export" }],
  });
  expect(JSON.stringify(page())).not.toContain("private-");
  db.run("UPDATE migrations SET owner_user_id='bob' WHERE source_repo='next'");
  expect(page().imports).toBeUndefined();
  db.run(
    "UPDATE migrations SET owner_user_id='alice', source_org='hidden-project' WHERE source_repo='next'",
  );
  expect(page().batch.totalCount).toBe(1);
  expect(page().imports).toBeUndefined();
  expect(JSON.stringify(page())).not.toContain("hidden-project");
  db.run("UPDATE migrations SET source_org='SRC'");
  db.run("UPDATE self_service_grants SET can_migrate=0 WHERE user_id='alice'");
  expect(page().imports).toBeUndefined();
  db.run("UPDATE self_service_grants SET can_migrate=1 WHERE user_id='alice'");
  db.run("DELETE FROM migration_batch_items WHERE source_repo='next'");
  expect(page().imports).toBeUndefined();
});

function queuedOwnedImport(grouped = true, provider: SourceProvider = "gitlab") {
  getDb().run(`INSERT INTO migrations(id,source_api_url,source_org,source_repo,target_org,target_repo,target_platform,state,started_at)
    VALUES ('blocker','https://gitlab.example','SRC','busy','dest','busy','ghes','running','now')`);
  if (!grouped)
    return submitOwnBatch("alice", {
      ...fixture(provider, "enterprise").selection,
      groupRepositories: false,
    });
  return submitOwnedImport(provider).batch;
}

function operatorCancel(id: string, owner = "alice") {
  return cancelRoute({
    params: { id },
    locals: { user: { id: owner, role: "operator" } },
  } as never);
}

test("scoped card exposes whole-import cancel and DELETE cancels both members once", async () => {
  const { batchId, jobIds } = queuedOwnedImport();
  const detail = () =>
    batchDetail(batchId, new URLSearchParams(), {
      user: { id: "alice", role: "operator" },
    } as App.Locals);
  expect(detail().imports?.[0]?.actions).toEqual({
    member: jobIds[0]!,
    canCancel: true,
    canRestart: false,
  });
  expect((await operatorCancel(jobIds[0]!)).status).toBe(200);
  expect(jobIds.map((id) => getMigration(id)?.state)).toEqual(["cancelled", "cancelled"]);
  expect(detail().imports?.[0]?.actions?.canRestart).toBe(true);
  expect((await operatorCancel(jobIds[0]!)).status).toBe(404);
});

const importDenials = [
  ["other caller", "", "bob"],
  ["revoked grant", "UPDATE self_service_grants SET can_migrate=0 WHERE user_id='alice'", "alice"],
  [
    "partial inventory",
    "DELETE FROM profile_source_inventory_projects WHERE path='SRC/next'",
    "alice",
  ],
  ["mixed owners", "UPDATE migrations SET owner_user_id='bob' WHERE source_repo='next'", "alice"],
  ["forged route", "UPDATE migrations SET target_org='other' WHERE source_repo='next'", "alice"],
  ["missing index", "DELETE FROM migration_batch_items WHERE source_repo='repo'", "alice"],
  [
    "forged order",
    "UPDATE migration_batch_items SET import_position=5 WHERE source_repo='repo'",
    "alice",
  ],
  [
    "position gap",
    "UPDATE migration_batch_items SET import_position=5 WHERE source_repo='next'",
    "alice",
  ],
  [
    "mixed batch",
    "UPDATE migrations SET batch_id=(SELECT batch_id FROM migrations WHERE source_repo='next') WHERE id='blocker'",
    "alice",
  ],
  [
    "nonleader appliance checkpoint",
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,created_at,updated_at)
    SELECT 'unexpected',id,'importing','guid','now','now' FROM migrations WHERE source_repo='next'`,
    "alice",
  ],
  ["stopped member", "UPDATE migrations SET state='failed' WHERE source_repo='next'", "alice"],
] as const;

test.each(importDenials)(
  "whole-import DELETE denies %s without changing any member",
  async (_, sql, user) => {
    const { jobIds } = queuedOwnedImport();
    if (sql) getDb().run(sql);
    const states = () => jobIds.map((id) => getMigration(id)?.state);
    const before = states();
    for (const id of jobIds) {
      const response = await operatorCancel(id, user);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Migration is unavailable for cancellation" });
    }
    expect(states()).toEqual(before);
  },
);

test("owner cancellation of an executing import preserves an unknown appliance outcome", async () => {
  const { batch, run } = submitOwnedImport("gitlab");
  const leader = batch.jobIds[0]!;
  const stopped = Promise.withResolvers<never>();
  run.mockImplementationOnce(async () => stopped.promise);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
  getDb().run(
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,created_at,updated_at)
    VALUES ('active',?,'importing','guid','now','now')`,
    [leader],
  );
  expect((await operatorCancel(batch.jobIds[1]!)).status).toBe(200);
  expect(batch.jobIds.map((id) => getMigration(id)?.state)).toEqual(["cancelling", "cancelling"]);
  stopped.reject(new Error("Remote response lost"));
  await Bun.sleep(0);
  expect(batch.jobIds.map((id) => getMigration(id)?.state)).toEqual([
    "reconciliation_required",
    "reconciliation_required",
  ]);
  expect(
    getDb()
      .query("SELECT phase,ghes_import_id FROM ghes_import_jobs WHERE migration_id=?")
      .get(leader),
  ).toEqual({ phase: "importing", ghes_import_id: "guid" });
});

function operatorRestart(id: string, owner = "alice", body = {}, role = "operator") {
  return restartRoute({
    params: { id },
    locals: { user: { id: owner, role } },
    request: new Request("http://localhost", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as never);
}

test("whole-import POST binds changed visibility before dispatching all members again", async () => {
  const { batch, run } = submitOwnedImport("gitlab");
  await Bun.sleep(0);
  const response = await operatorRestart(batch.jobIds[1]!, "alice", {
    targetRepoVisibility: "internal",
  });
  expect(response.status).toBe(200);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[1]![0].claims?.map((c) => c.id)).toEqual(batch.jobIds);
  for (const id of batch.jobIds)
    expect(JSON.parse(getMigration(id)!.requestOptions!)).toMatchObject({
      targetRepoVisibility: "internal",
      profileRunId: "profile",
    });
});

test.each([
  ...importDenials.filter(([label]) => label !== "stopped member"),
  [
    "mixed stopped states",
    "UPDATE migrations SET state='cancelled' WHERE source_repo='next'",
    "alice",
  ],
  [
    "changed options",
    "UPDATE migrations SET request_options='{}' WHERE source_repo='next'",
    "alice",
  ],
  [
    "lost remote response",
    "UPDATE migrations SET pipeline_step='archive_upload' WHERE source_repo='repo'",
    "alice",
  ],
  [
    "held member",
    "UPDATE migrations SET state='reconciliation_required' WHERE source_repo='repo'",
    "alice",
  ],
  [
    "locked import",
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,created_at,updated_at)
    SELECT 'held',id,'failed','guid','now','now' FROM migrations WHERE source_repo='repo'`,
    "alice",
  ],
  [
    "incomplete archive check",
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,created_at,updated_at)
    SELECT 'held',id,'failed','archive','now','now' FROM migrations WHERE source_repo='repo';
    UPDATE migration_batch_items SET archive_missing=1 WHERE source_repo='repo'`,
    "alice",
  ],
])(
  "whole-import POST denies %s without changing membership, checkpoints or events",
  async (_, sql, owner) => {
    const { batchId, jobIds } = queuedOwnedImport();
    const db = getDb();
    db.run("UPDATE migrations SET state='failed' WHERE batch_id=?", [batchId]);
    if (sql) db.exec(sql);
    const snapshot = () =>
      ["migrations", "migration_batch_items", "ghes_import_jobs", "events"].map((table) =>
        db.query(`SELECT * FROM ${table}`).all(),
      );
    const before = snapshot();
    expect(
      batchDetail(batchId, new URLSearchParams(), {
        user: { id: owner, role: "operator" },
      } as App.Locals).imports?.some((card) => card.actions?.canRestart),
    ).toBeFalsy();
    for (const id of jobIds) {
      const response = await operatorRestart(id, owner);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "Migration is unavailable for restart" });
    }
    expect(snapshot()).toEqual(before);
  },
);

test("checked restart preserves the export checkpoint and all admitted members", async () => {
  const { batchId, jobIds } = queuedOwnedImport();
  const db = getDb();
  db.run("UPDATE migrations SET state='failed' WHERE batch_id=?", [batchId]);
  db.run(
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,created_at,updated_at)
    VALUES ('export',?,'failed','archive','now','now')`,
    [jobIds[0]!],
  );
  db.run("UPDATE migration_batch_items SET archive_missing=(source_repo='next') WHERE batch_id=?", [
    batchId,
  ]);
  const card = batchDetail(batchId, new URLSearchParams(), {
    user: { id: "alice", role: "operator" },
  } as App.Locals).imports![0]!;
  expect(card.actions?.canRestart).toBe(true);
  for (const body of [
    { withoutMissing: true, members: jobIds },
    { targetOrg: "other" },
    { ownerUserId: "alice", members: jobIds },
  ])
    expect((await operatorRestart(jobIds[0]!, "alice", body)).status).toBe(400);
  expect((await operatorRestart(jobIds[0]!)).status).toBe(200);
  expect((await operatorRestart(jobIds[0]!)).status).toBe(404);
  expect(jobIds.map((id) => getMigration(id)?.state)).toEqual(["queued", "queued"]);
  expect(
    db
      .query("SELECT fresh_export_job_id FROM migration_batch_items WHERE migration_id=?")
      .get(jobIds[0]!),
  ).toEqual({ fresh_export_job_id: "export" });
});

test.each(["admin", "operator"])(
  "%s excludes only the checked missing leader and dispatches the retained import",
  async (role) => {
    const { batch, run } = submitOwnedImport("gitlab", ["next", "last"]);
    await Bun.sleep(0);
    const [missing, retained] = batch.jobIds;
    const remaining = batch.jobIds.slice(1);
    const db = getDb();
    db.run(
      `INSERT INTO ghes_import_jobs(id,migration_id,phase,archive_path,created_at,updated_at)
    VALUES ('export',?,'failed','local','now','now')`,
      [missing!],
    );
    const request = () =>
      operatorRestart(
        retained!,
        role === "admin" ? "admin" : "alice",
        { withoutMissing: true, targetRepoVisibility: "internal" },
        role,
      );
    const snapshot = () =>
      ["migrations", "migration_batch_items", "events", "ghes_import_jobs"].map((table) =>
        db.query(`SELECT * FROM ${table}`).all(),
      );
    async function expectDenied() {
      const before = snapshot();
      expect((await request()).ok).toBe(false);
      expect(snapshot()).toEqual(before);
    }
    for (const flag of [0, 1]) {
      db.run("UPDATE migration_batch_items SET archive_missing=?", [flag]);
      await expectDenied();
    }
    db.run("UPDATE migration_batch_items SET archive_missing=(import_position=0)");
    db.run("UPDATE migrations SET owner_user_id='bob' WHERE id=?", [missing!]);
    await expectDenied();
    db.run("UPDATE migrations SET owner_user_id='alice' WHERE id=?", [missing!]);
    db.run("UPDATE ghes_import_jobs SET ghes_import_id='guid'");
    await expectDenied();
    db.run("UPDATE ghes_import_jobs SET ghes_import_id=NULL");
    db.run("DELETE FROM profile_source_inventory_projects WHERE path='SRC/repo'");
    await expectDenied();
    db.run(
      "INSERT INTO profile_source_inventory_projects(run_id,position,source_id,path,payload) VALUES ('profile',0,'1','SRC/repo','{}')",
    );
    db.run(`INSERT INTO migrations(id,source_api_url,source_org,source_repo,target_org,target_repo,target_platform,state,started_at)
      VALUES ('blocker','https://gitlab.example','SRC','busy','dest','busy','ghes','running','now')`);
    expect((await request()).status).toBe(200);
    expect(remaining.map((id) => getMigration(id)?.state)).toEqual(["queued", "queued"]);
    db.run("DELETE FROM migrations WHERE id='blocker'");
    recoverOrphans();
    await Bun.sleep(0);
    expect(run.mock.calls[1]?.[0].claims?.map((c) => c.id)).toEqual(remaining);
    expect(getMigration(missing!)?.state).toBe("failed");
    expect(JSON.parse(getMigration(retained!)!.requestOptions!)).toMatchObject({
      targetRepoVisibility: "internal",
      profileRunId: "profile",
    });
    expect(
      db
        .query("SELECT fresh_export_job_id FROM migration_batch_items WHERE migration_id=?")
        .get(missing!),
    ).toEqual({ fresh_export_job_id: "export" });
    expect(
      batchDetail(batch.batchId, new URLSearchParams(), {
        user: { id: "alice", role: "operator" },
      } as App.Locals).imports?.[0]?.repositories.map((r) => r.migrationId),
    ).toEqual(remaining);
  },
);

function heldImport(prepared = false, grouped = true, provider: SourceProvider = "gitlab") {
  const { batchId, jobIds } = queuedOwnedImport(grouped, provider);
  const leader = jobIds[0]!;
  const db = getDb();
  const key = JSON.stringify([getMigration(leader)!.sourceApiUrl, "private-identity"]);
  db.run("UPDATE migrations SET state='reconciliation_required' WHERE batch_id=?", [batchId]);
  db.run("UPDATE migrations SET pipeline_step='source_export' WHERE id=?", [leader]);
  db.run(
    `INSERT INTO ghes_import_jobs(id,migration_id,phase,ghes_import_id,archive_path,archive_sha256,review_identities,created_at,updated_at)
    VALUES ('held',?,?,?,'private-archive','sha',?,'now','now')`,
    [
      leader,
      prepared ? "mapping_review" : "archive_review",
      prepared ? "private-guid" : null,
      JSON.stringify([{ kind: "user", key }]),
    ],
  );
  if (prepared) seedMappingStop(leader, "private-guid");
  const post = (owner = "alice", member = leader, extra = {}) =>
    batchActions.continueOwnedImport!({
      params: { id: batchId },
      locals: { authEnabled: true, user: { id: owner, role: "operator" } },
      request: new Request("http://localhost/", {
        method: "POST",
        body: new URLSearchParams({ member, ...extra }),
      }),
    } as never);
  const approve = () =>
    saveApprovedMapping({
      targetApiUrl: "https://ghes.example/api/v3",
      targetOrg: "dest",
      sourceKind: "ghe-migrator:gitlab",
      sourceIdentity: key,
      targetLogin: "approved",
    });
  return { jobIds, batchId, post, approve, key };
}

const waitingExplanation = "Available once everyone in this import is mapped.";

function continuationEvents() {
  return getDb()
    .query(
      "SELECT actor_user_id,resource_type,resource_id,metadata FROM audit_events WHERE action='operator.migration.continued'",
    )
    .all();
}

function expectContinuationEvent(id: string) {
  expect(continuationEvents()).toEqual([
    { actor_user_id: "alice", resource_type: "migration", resource_id: id, metadata: "{}" },
  ]);
}

test("standalone operator Continue audits only the successful action", async () => {
  const { jobIds, approve } = heldImport(false, false);
  const id = jobIds[0]!;
  const post = (owner: string) =>
    detailActions.continueImport!({
      params: { id },
      locals: { user: { role: "operator", id: owner }, authEnabled: true },
    } as never);
  expect(await post("alice")).toMatchObject({ status: 409 });
  approve();
  expect(await post("bob")).toMatchObject({ status: 409 });
  expect(continuationEvents()).toEqual([]);
  expect(await post("alice")).toEqual({ queued: true });
  expectContinuationEvent(id);
});

test.each(["mapping_review", "importing", "unlocking"])(
  "a %s checkpoint without saved review identities omits the mapping explanation",
  (phase) => {
    const { batchId } = heldImport(true);
    getDb().run("UPDATE ghes_import_jobs SET phase=?,review_identities=NULL", [phase]);
    const card = batchDetail(batchId, new URLSearchParams(), {
      user: { id: "alice", role: "operator" },
    } as App.Locals).imports?.[0];
    expect(card).toBeDefined();
    expect(JSON.stringify(card)).not.toContain(waitingExplanation);
  },
);

test.each([false, true])(
  "owned Continue submits the same ready checkpoint (prepared=%s)",
  async (prepared) => {
    const { jobIds, batchId, post, approve } = heldImport(prepared);
    const card = () =>
      batchDetail(batchId, new URLSearchParams(), {
        user: { id: "alice", role: "operator" },
      } as App.Locals).imports?.[0];
    expect(card()?.mappingReview?.message).toContain(waitingExplanation);
    expect(card()?.mappingReview?.continueMember).toBeNull();
    expect(await post()).toMatchObject({ status: 409 });
    approve();
    expect(card()?.mappingReview?.message).not.toContain(waitingExplanation);
    expect(card()?.mappingReview?.continueMember).toBe(jobIds[0]!);
    expect(JSON.stringify(card())).not.toContain("private-");
    expect(await post("alice", jobIds[1]!)).toMatchObject({ status: 409 });
    expect(await post("alice", jobIds[0]!, { members: "partial" })).toMatchObject({ status: 409 });
    const checkpoint = () => getDb().query("SELECT * FROM ghes_import_jobs").all();
    const before = checkpoint();
    expect(continuationEvents()).toEqual([]);
    expect(await post()).toEqual({ queued: true });
    expectContinuationEvent(jobIds[0]!);
    expect(jobIds.map((id) => getMigration(id)?.state)).toEqual(["queued", "queued"]);
    expect(checkpoint()).toEqual(before);
  },
);

test.each([
  ...importDenials,
  ["unresolved runner command", "UPDATE ghes_import_jobs SET runner_binding='pending'", "alice"],
  ["uncertain import", "UPDATE ghes_import_jobs SET phase='importing'", "alice"],
  ["uncertain unlock", "UPDATE ghes_import_jobs SET phase='unlocking'", "alice"],
  ["unconfirmed decisions", "UPDATE ghes_import_jobs SET review_identities=NULL", "alice"],
  [
    "inconsistent leader step",
    "UPDATE migrations SET pipeline_step='archive_upload' WHERE source_repo='repo'",
    "alice",
  ],
] as const)("owned Continue denies %s without writes", async (_, sql, owner) => {
  const { post, approve } = heldImport(true);
  approve();
  if (sql) getDb().exec(sql);
  const writes = () => getDb().query("SELECT total_changes() AS writes").get();
  const before = writes();
  expect(await post(owner)).toMatchObject({ status: 409 });
  expect(writes()).toEqual(before);
});

test.each([
  ["approved decision removed", "DELETE FROM migration_identity_mappings"],
  [
    "member removed from inventory",
    "DELETE FROM profile_source_inventory_projects WHERE path='SRC/next'",
  ],
  [
    "changed membership order",
    "UPDATE migration_batch_items SET import_position=5 WHERE source_repo='next'",
  ],
])("owned Continue rechecks %s at dispatch", async (_, change) => {
  const { jobIds, post, approve } = heldImport(true);
  approve();
  expect(await post()).toEqual({ queued: true });
  getDb().run(change!);
  getDb().run("DELETE FROM migrations WHERE id='blocker'");
  drainQueue();
  await Bun.sleep(0);
  expect(jobIds.map((id) => getMigration(id)?.state)).toEqual([
    "reconciliation_required",
    "reconciliation_required",
  ]);
  expect(getDb().query("SELECT phase,ghes_import_id FROM ghes_import_jobs").get()).toEqual({
    phase: "mapping_review",
    ghes_import_id: "private-guid",
  });
});

test("the owned Continue action dispatches the entire reviewed import on the retained GUID", async () => {
  const { jobIds, post, approve } = heldImport(true);
  const first = getMigration(jobIds[0]!)!;
  const executor = getRegisteredMigrationExecutor(first);
  const run = spyOn(executor, "run").mockImplementation(async ({ claims }) => {
    expect(claims?.map((c) => c.id)).toEqual(jobIds);
    expect(
      getDb().query("SELECT phase,ghes_import_id,archive_path FROM ghes_import_jobs").get(),
    ).toEqual({
      phase: "mapping_review",
      ghes_import_id: "private-guid",
      archive_path: "private-archive",
    });
    return { ...first, state: "succeeded" };
  });
  getDb().run("DELETE FROM migrations WHERE id='blocker'");
  approve();
  expect(await post()).toEqual({ queued: true });
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
  expect(jobIds.map((id) => getMigration(id)?.state)).toEqual(["succeeded", "succeeded"]);
});

function pausedArchive(
  grouped = true,
  state = "active",
  team = false,
  during = () => {},
  provider: SourceProvider = "gitlab",
) {
  const { jobIds, post, approve, key } = heldImport(false, grouped, provider);
  const id = jobIds[0]!;
  const db = getDb();
  const person = {
    sourceIdentity: key,
    displayName: "Private",
    login: "private-identity",
    sourceState: state,
  };
  db.run("UPDATE profile_source_inventory_projects SET identities=?", [
    JSON.stringify({
      people: { kind: "exact", records: [person] },
      teams: { kind: "exact", records: [] },
    }),
  ]);
  db.run("UPDATE migrations SET state='running' WHERE id!='blocker'");
  db.run("UPDATE ghes_import_jobs SET phase='archive_ready'");
  const identities = [{ kind: "user" as const, key }];
  checkDecisions(
    getMigration(id)!,
    team ? [...identities, { kind: "team", key }] : identities,
    !grouped,
    "sha",
  );
  spyOn(docker, "hashArchive").mockResolvedValue("sha");
  const lookup = mock(async () => {
    during();
    return { data: { type: "User", login: "Existing", suspended_at: null } };
  });
  spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: { getByUsername: lookup },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
  const request = (body = {}, owner = "alice") =>
    archiveReview({
      params: { id },
      locals: { authEnabled: true, user: { id: owner, role: "operator" } },
      request: new Request("http://localhost/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    } as never);
  const action = (binding: string, action = "approve", sourceIdentity = key) => ({
    binding,
    person: { action, sourceIdentity, login: "existing" },
  });
  return { request, action, id, key, lookup, post, approve, jobIds };
}

test.each(
  (["gitlab", "bitbucket-server"] as const).flatMap((provider) =>
    [true, false].map((grouped) => ({ provider, grouped })),
  ),
)(
  "$provider archive approval waits for explicit Continue and preserves admission (grouped $grouped)",
  async ({ grouped, provider }) => {
    const { request, action, id, key, post, jobIds } = pausedArchive(
      grouped,
      "active",
      false,
      undefined,
      provider,
    );
    const snapshot = () =>
      getDb().query("SELECT request_options,owned_import_digest FROM migrations").all();
    const original = snapshot();
    expect((await request({}, "bob")).status).toBe(403);
    const result = await (await request()).json();
    expect(result.people).toEqual([{ sourceIdentity: key, editable: true }]);
    expect(JSON.stringify(result)).not.toContain("private-archive");
    expect((await request(action(result.binding), "bob")).status).toBe(403);
    expect((await request(action(result.binding, "approve", "outside"))).status).toBe(403);
    expect(await (await request(action(result.binding, "lookup"))).json()).toEqual({
      candidate: { login: "Existing" },
    });
    expect(admittedPeople(getMigration(id)!).size).toBe(0);
    expect((await request(action(result.binding))).status).toBe(200);
    expect((await request(action(result.binding))).status).toBe(403);
    expect(snapshot()).toEqual(original);
    expect(admittedPeople(getMigration(id)!).get(key)).toEqual({
      target: "Existing",
      assigned: true,
    });
    expect(jobIds.map((i) => getMigration(i)?.state)).toEqual(
      jobIds.map(() => "reconciliation_required"),
    );
    expect(getDb().query("SELECT phase,ghes_import_id FROM ghes_import_jobs").get()).toEqual({
      phase: "archive_review",
      ghes_import_id: null,
    });
    expect(
      getDb().query("SELECT 1 FROM migration_identity_mappings WHERE status='approved'").get(),
    ).toBeNull();
    const continued = grouped
      ? await post()
      : await detailActions.continueImport!({
          params: { id },
          locals: { user: { role: "operator", id: "alice" }, authEnabled: true },
        } as never);
    expect(continued).toEqual({ queued: true });
    recoverInterruptedMigrations(getDb());
    expect(getMigration(id)?.state).toBe("queued");
    expect(admittedPeople(getMigration(id)!).get(key)?.target).toBe("Existing");
  },
);

test.each([
  "UPDATE self_service_grants SET can_migrate=0",
  "UPDATE ghes_import_jobs SET archive_sha256='changed'",
  "DELETE FROM migration_batch_items WHERE import_position=1",
  "UPDATE ghes_import_jobs SET phase='mapping_review',ghes_import_id='guid'",
])("archive rechecks after account lookup %s", async (sql) => {
  const { request, action, id } = pausedArchive(true, "active", false, () => getDb().run(sql));
  const { binding } = await (await request()).json();
  expect((await request(action(binding))).status).toBe(403);
  expect(admittedPeople(getMigration(id)!).size).toBe(0);
});
test.each(["unknown", "left", "team"])("operator cannot resolve archive %s", async (hold) => {
  const { request, action, lookup, post } = pausedArchive(
    true,
    hold === "team" ? "active" : hold,
    hold === "team",
  );
  const result = await (await request()).json();
  expect(result.adminRequired).toBe(true);
  expect((await request(action(result.binding))).status).toBe(403);
  expect(lookup).not.toHaveBeenCalled();
  expect(await post()).toMatchObject({ status: 409 });
});
test.each([
  "UPDATE ghes_import_jobs SET archive_sha256='new'",
  "UPDATE self_service_grants SET id='different' WHERE user_id='alice'",
  "DELETE FROM migration_batch_items WHERE import_position=1",
])("archive approvals cannot survive %s", async (sql) => {
  const { request, action, id, post } = pausedArchive();
  const { binding } = await (await request()).json();
  expect((await request(action(binding))).status).toBe(200);
  getDb().run(sql);
  expect(admittedPeople(getMigration(id)!).size).toBe(0);
  expect(await post()).toMatchObject({ status: 409 });
});

test("an administrator decision made during lookup takes precedence", async () => {
  const fixture = pausedArchive(true, "active", false, () => fixture.approve());
  const { binding } = await (await fixture.request()).json();
  expect((await fixture.request(fixture.action(binding))).status).toBe(403);
  expect(admittedPeople(getMigration(fixture.id)!).size).toBe(0);
  expect(await fixture.post()).toEqual({ queued: true });
});

test("replacing retained bytes during GHES verification refuses approval", async () => {
  const { request, action, id } = pausedArchive(true, "active", false, () =>
    spyOn(docker, "hashArchive").mockResolvedValue("changed"),
  );
  const { binding } = await (await request()).json();
  expect((await request(action(binding))).status).toBe(403);
  expect(admittedPeople(getMigration(id)!).size).toBe(0);
});

test("a known team still prevents approval after reusable team mapping", async () => {
  const { request, action, key } = pausedArchive(true, "active", true);
  saveApprovedMapping({
    targetApiUrl: "https://ghes.example/api/v3",
    targetOrg: "dest",
    sourceKind: "ghe-migrator:gitlab:team",
    sourceIdentity: key,
    targetLogin: "approved-team",
  });
  const result = await (await request()).json();
  expect(result.people).toEqual([{ sourceIdentity: key, editable: false }]);
  expect((await request(action(result.binding))).status).toBe(403);
});

test("the approved login persists through queued recovery and preparation only for the same job", async () => {
  const { request, action, key, post, id } = pausedArchive();
  const { binding } = await (await request()).json();
  expect((await request(action(binding))).status).toBe(200);
  expect(await post()).toEqual({ queued: true });
  const db = getDb();
  db.run("UPDATE migrations SET state='running' WHERE id!='blocker'");
  db.run("UPDATE ghes_import_jobs SET phase='preparing',ghes_import_id='retained'");
  configureOperatorJobPolicy();
  expect(admittedPeople(getMigration(id)!).get(key)?.target).toBe("Existing");
  expect((await request()).status).toBe(403);
  db.run("UPDATE ghes_import_jobs SET archive_sha256='different'");
  expect(admittedPeople(getMigration(id)!).size).toBe(0);
});

test.each([0, 1])(
  "standalone approval preserves exporter source lock observation %i",
  async (state) => {
    const { request, action } = pausedArchive(false);
    getDb().run("UPDATE ghes_import_jobs SET source_was_archived=?", [state]);
    const { binding } = await (await request()).json();
    expect((await request(action(binding))).status).toBe(200);
    expect(getDb().query("SELECT source_was_archived FROM ghes_import_jobs").get()).toEqual({
      source_was_archived: state,
    });
  },
);

test("an assigned operator sees when destination counts were observed", async () => {
  const { selection } = fixture();
  const {
    jobIds: [id],
  } = submitOwnBatch("alice", selection);
  await Bun.sleep(0);
  const observedAt = "2026-12-29T18:00:00.000Z";
  const counts = { commits: 42, branches: 2, tags: 1, issues: 3, pullRequests: 4, releases: 0 };
  getDb().run(
    "UPDATE migrations SET state='succeeded', target_counts=?, target_counts_observed_at=? WHERE id=?",
    [JSON.stringify(counts), observedAt, id!],
  );
  expect(getVisibleJob("alice", id!)).toMatchObject({
    targetCounts: counts,
    targetCountsObservedAt: observedAt,
  });
  getDb().run("DELETE FROM self_service_grants WHERE user_id='alice'");
  expect(getVisibleJob("alice", id!)).toBeNull();
});
