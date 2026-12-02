/**
 * Characterizes how stored migrate rows are read: the exact failure for each
 * unreadable required column, the lenient fallback for optional columns, and the
 * quarantine, skip, and null-return paths that callers rely on.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { mappingKey } from "$lib/source/mapping-key";
import {
  getBatchListItem,
  getBatchMigrations,
  getBatchSourceProviderValues,
  getRestartableBatchCount,
  listBatchItemsPaginated,
  rowToBatchListItem,
} from "./batches";
import { eventDownloadPages, getEvents, getRecentActivity } from "./events";
import { listIdentityMappings, saveIdentityMappings } from "./identity-mappings";
import {
  getGhesImportJob,
  getGhesImportJobByMigrationId,
  getRecoverableGhesImportJobs,
} from "./import-jobs";
import { getMigrationMetrics } from "./metrics";
import {
  getBatchMigrationByItem,
  getMigration,
  getNextQueuedMigration,
  getOwnedMigration,
  getQueuedEnvMigrations,
  getRecoverableMigrations,
  listMigrationsPaginated,
  rowsToMigrations,
  rowToMigration,
  searchMigrationsPaginated,
} from "./migrations";
import { migrateStore, pruneTerminalMigrationHistory } from "./schema";

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "m1",
    batch_id: "batch-1",
    github_migration_id: "RM_1",
    source_provider: "github",
    source_api_url: "https://api.github.com",
    target_profile_id: "ghec",
    target_platform: "ghec",
    target_api_url: "https://api.github.com",
    source_org: "acme",
    source_repo: "widget",
    target_org: "acme-cloud",
    target_repo: "widget",
    state: "running",
    failure_reason: "boom",
    migration_log_url: "https://example.com/log",
    warnings_count: 2,
    source_counts: null,
    target_counts: null,
    source_size_kb: 12,
    started_at: "2026-08-17T12:00:00.000Z",
    completed_at: "2026-08-17T13:00:00.000Z",
    elapsed_seconds: 3.5,
    auth_mode: "env-pat",
    request_options: "{}",
    owner_user_id: "user-1",
    ...overrides,
  };
}

function failure(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
}

describe("migration rows", () => {
  test("maps every column in the published key order", () => {
    const migration = rowToMigration(row({ record_id: 7 }));
    expect(Object.keys(migration)).toEqual([
      "id",
      "ownerUserId",
      "batchId",
      "githubMigrationId",
      "sourceProvider",
      "sourceApiUrl",
      "targetProfileId",
      "targetPlatform",
      "targetApiUrl",
      "sourceOrg",
      "sourceRepo",
      "targetOrg",
      "targetRepo",
      "state",
      "failureReason",
      "migrationLogUrl",
      "warningsCount",
      "sourceCounts",
      "targetCounts",
      "sourceSizeKb",
      "startedAt",
      "completedAt",
      "elapsedSeconds",
      "authMode",
      "requestOptions",
    ]);
    expect(migration).toEqual({
      id: "m1",
      ownerUserId: "user-1",
      batchId: "batch-1",
      githubMigrationId: "RM_1",
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      targetProfileId: "ghec",
      targetPlatform: "ghec",
      targetApiUrl: "https://api.github.com",
      sourceOrg: "acme",
      sourceRepo: "widget",
      targetOrg: "acme-cloud",
      targetRepo: "widget",
      state: "running",
      failureReason: "boom",
      migrationLogUrl: "https://example.com/log",
      warningsCount: 2,
      sourceCounts: null,
      targetCounts: null,
      sourceSizeKb: 12,
      startedAt: "2026-08-17T12:00:00.000Z",
      completedAt: "2026-08-17T13:00:00.000Z",
      elapsedSeconds: 3.5,
      authMode: "env-pat",
      requestOptions: "{}",
    });
  });

  test.each([
    [{ id: 1 }, "Invalid migration row: missing id"],
    [{ source_api_url: null }, "Invalid migration row m1: missing source_api_url"],
    [{ source_provider: "svn" }, "Invalid migration row m1: invalid source_provider"],
    [{ target_profile_id: 1 }, "Invalid migration row m1: missing target_profile_id"],
    [{ target_platform: "gitea" }, "Invalid migration row m1: invalid target_platform"],
    [{ target_api_url: undefined }, "Invalid migration row m1: missing target_api_url"],
    [{ source_org: null }, "Invalid migration row m1: missing source_org"],
    [{ source_repo: null }, "Invalid migration row m1: missing source_repo"],
    [{ target_org: null }, "Invalid migration row m1: missing target_org"],
    [{ target_repo: null }, "Invalid migration row m1: missing target_repo"],
    [{ state: "paused" }, 'Invalid migration row m1: invalid state "paused"'],
    [{ state: 3 }, 'Invalid migration row m1: invalid state "3"'],
    [{ started_at: null }, "Invalid migration row m1: missing started_at"],
    [{ warnings_count: "2" }, "Invalid migration row m1: invalid warnings_count"],
    [{ source_counts: "{" }, "Invalid stored migration m1 source counts"],
    [{ target_counts: '{"commits":1}' }, "Invalid stored migration m1 target counts"],
    [{ target_counts: "null" }, "Invalid stored migration m1 target counts"],
  ])("rejects %o with its first failing column", (overrides, message) => {
    expect(failure(() => rowToMigration(row(overrides)))).toBe(message);
  });

  test("reports the earliest checked column when several are unreadable", () => {
    expect(
      failure(() => rowToMigration(row({ state: "paused", source_org: null, target_api_url: 1 }))),
    ).toBe("Invalid migration row m1: missing target_api_url");
    expect(failure(() => rowToMigration(row({ warnings_count: null, started_at: null })))).toBe(
      "Invalid migration row m1: missing started_at",
    );
  });

  test("reads unusable optional columns as absent", () => {
    const migration = rowToMigration(
      row({
        owner_user_id: 5,
        batch_id: 1,
        github_migration_id: 2,
        failure_reason: 3,
        migration_log_url: 4,
        source_size_kb: "12",
        completed_at: 5,
        elapsed_seconds: "3.5",
        auth_mode: "oauth",
        request_options: 6,
      }),
    );
    expect("ownerUserId" in migration).toBe(false);
    expect(migration).toMatchObject({
      batchId: null,
      githubMigrationId: null,
      failureReason: null,
      migrationLogUrl: null,
      sourceSizeKb: null,
      completedAt: null,
      elapsedSeconds: null,
      authMode: null,
      requestOptions: null,
    });
    const sparse = row();
    for (const key of ["owner_user_id", "batch_id", "auth_mode", "source_size_kb"])
      delete sparse[key];
    expect(rowToMigration(sparse)).toMatchObject({ batchId: null, authMode: null });
    expect("ownerUserId" in rowToMigration(sparse)).toBe(false);
  });

  test("keeps every supported auth mode and parses stored counts", () => {
    for (const authMode of ["request-pat", "request-app", "env-app", "env-pat"]) {
      expect(rowToMigration(row({ auth_mode: authMode })).authMode).toBe(authMode as never);
    }
    const counts = { commits: 1, branches: 2, tags: 3, issues: 4, pullRequests: 5, releases: 6 };
    expect(
      rowToMigration(row({ source_counts: JSON.stringify(counts), target_counts: null }))
        .sourceCounts,
    ).toEqual(counts);
  });

  test("skips unreadable rows and reports their identifiers", () => {
    const unreadable: unknown[] = [];
    const migrations = rowsToMigrations(
      [row({ id: "a" }), row({ id: "b", state: "paused" }), row({ id: "c" })],
      (id) => unreadable.push(id),
    );
    expect(migrations.map(({ id }) => id)).toEqual(["a", "c"]);
    expect(unreadable).toEqual(["b"]);
    expect(rowsToMigrations([row({ warnings_count: null })])).toEqual([]);
  });
});

describe("stored migration reads", () => {
  beforeEach(() => initStore(":memory:", [migrateStore]));
  afterEach(closeStore);

  function insert(id: string, columns: Record<string, string | number | null> = {}): void {
    const values: Record<string, string | number | null> = {
      id,
      source_provider: "github",
      source_api_url: "https://api.github.com",
      source_org: "acme",
      source_repo: id,
      target_org: "acme-cloud",
      target_repo: id,
      state: "succeeded",
      started_at: `2026-08-17T12:00:0${id.length}.000Z`,
      ...columns,
    };
    const names = Object.keys(values);
    getDb()
      .prepare(
        `INSERT INTO migrations (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      )
      .run(...Object.values(values));
  }

  test("returns null for an unknown stored provider but rejects other unreadable rows", () => {
    insert("svn", { source_provider: "svn", owner_user_id: "u1", batch_id: "b1" });
    insert("bad", { state: "paused", owner_user_id: "u1" });
    expect(getMigration("svn")).toBeNull();
    expect(getBatchMigrationByItem("b1", "acme", "svn", "svn")).toBeNull();
    expect(failure(() => getMigration("bad"))).toBe(
      'Invalid migration row bad: invalid state "paused"',
    );
    expect(failure(() => getOwnedMigration("u1", "svn"))).toBe(
      "Invalid migration row svn: invalid source_provider",
    );
    expect(getOwnedMigration("u2", "bad")).toBeNull();
  });

  test("lists readable rows while counting every executable row", () => {
    insert("a");
    insert("bb", { warnings_count: "many" });
    insert("ccc");
    insert("svn", { source_provider: "svn" });
    const page = listMigrationsPaginated({ page: 1, limit: 10 });
    expect(page.total).toBe(3);
    expect(page.data.map(({ id }) => id)).toEqual(["ccc", "a"]);
    const search = searchMigrationsPaginated({ page: 1, limit: 10, q: "b" });
    expect(search.total).toBe(1);
    expect(search.data).toEqual([]);
  });

  test("quarantines an unreadable dispatch candidate by its saved remote work", () => {
    insert("q", { state: "queued", auth_mode: "env-pat", warnings_count: "x" });
    insert("qq", {
      state: "queued",
      auth_mode: "env-pat",
      warnings_count: "x",
      github_migration_id: "RM_2",
    });
    insert("r", {
      state: "running",
      auth_mode: "env-pat",
      github_migration_id: "RM_3",
      target_platform: "gitea",
    });
    expect(getNextQueuedMigration()).toEqual({ id: "q", migration: null });
    expect(getQueuedEnvMigrations()).toEqual([]);
    expect(getRecoverableMigrations()).toEqual([]);
    const states = getDb()
      .query("SELECT id, state, failure_reason, completed_at IS NOT NULL AS done FROM migrations")
      .all();
    expect(states).toEqual([
      { id: "q", state: "failed", failure_reason: "Stored migration data is unreadable", done: 1 },
      {
        id: "qq",
        state: "reconciliation_required",
        failure_reason: "Stored migration data is unreadable",
        done: 1,
      },
      {
        id: "r",
        state: "reconciliation_required",
        failure_reason: "Stored migration data is unreadable",
        done: 1,
      },
    ]);
  });

  test("reads batch members, providers, and aggregates", () => {
    insert("a", { batch_id: "b1", state: "failed" });
    insert("bb", { batch_id: "b1", state: "failed", warnings_count: "x" });
    insert("ccc", { batch_id: "b1", state: "queued", target_platform: "ghes" });
    insert("dddd", { batch_id: "b1", source_provider: "svn", state: "failed" });
    const unreadable: string[] = [];
    expect(
      getBatchMigrations("b1", undefined, (id) => unreadable.push(id)).map((m) => m.id),
    ).toEqual(["a", "ccc"]);
    expect(unreadable).toEqual(["bb"]);
    expect(getBatchSourceProviderValues("b1").sort()).toEqual(["github", "svn"]);
    expect(getRestartableBatchCount("b1")).toBe(2);
    expect(getBatchListItem("b1")).toEqual({
      id: "b1",
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      targetPlatform: "ghec",
      mixedRoute: true,
      totalCount: 3,
      queuedCount: 1,
      pendingCount: 0,
      runningCount: 0,
      cancellingCount: 0,
      succeededCount: 0,
      failedCount: 2,
      cancelledCount: 0,
      reconciliationRequiredCount: 0,
      startedAt: "2026-08-17T12:00:01.000Z",
    });
    expect(listBatchItemsPaginated({ page: 1, limit: 5 })).toMatchObject({ total: 1 });
    expect(getBatchListItem("missing")).toBeNull();
  });

  test("rejects an aggregate whose provider or route is unreadable", () => {
    const aggregate = { batch_id: "b9", source_api_url: "u", target_platform: "ghec" };
    expect(failure(() => rowToBatchListItem({ ...aggregate, source_provider: "svn" }))).toBe(
      "Invalid batch row b9: invalid source provider",
    );
    expect(
      failure(() =>
        rowToBatchListItem({ ...aggregate, source_provider: "github", source_api_url: 1 }),
      ),
    ).toBe("Invalid batch row b9: invalid migration path");
    expect(
      failure(() =>
        rowToBatchListItem({ ...aggregate, source_provider: "github", target_platform: "x" }),
      ),
    ).toBe("Invalid batch row b9: invalid migration path");
  });

  test("skips events whose type or payload is unreadable", () => {
    insert("m");
    const add = getDb().prepare(
      "INSERT INTO events (migration_id, event_type, phase, payload, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    add.run("m", "banner", null, '{"message":"one"}', "t1");
    add.run("m", "mystery", null, '{"message":"two"}', "t2");
    add.run("m", "banner", null, "{", "t3");
    add.run("m", "failure", "EXPORTING", '{"error":"four"}', "t4");
    add.run("m", "restart", null, '{"message":"five"}', "t5");
    expect(getEvents("m")).toEqual([
      {
        id: 1,
        migrationId: "m",
        eventType: "banner",
        phase: null,
        payload: { message: "one" },
        createdAt: "t1",
      },
      {
        id: 4,
        migrationId: "m",
        eventType: "failure",
        phase: "EXPORTING",
        payload: { error: "four" },
        createdAt: "t4",
      },
    ]);
    expect(getEvents("m", 1).map(({ id }) => id)).toEqual([4]);
    expect([...eventDownloadPages("m")].flat().map(({ id }) => id)).toEqual([1, 4]);
    expect(getRecentActivity()).toEqual([
      {
        id: 4,
        migrationId: "m",
        kind: "failed",
        repo: "acme/m",
        summary: "four",
        createdAt: "t4",
      },
      {
        id: 1,
        migrationId: "m",
        kind: "notice",
        repo: "acme/m",
        summary: "one",
        createdAt: "t1",
      },
    ]);
  });

  test("reads GHES import jobs and rejects an unknown phase", () => {
    insert("m");
    insert("n");
    const add = getDb().prepare(
      `INSERT INTO ghes_import_jobs (id, migration_id, phase, source_was_archived, created_at, updated_at)
       VALUES (?, ?, ?, ?, 't0', 't1')`,
    );
    add.run("j1", "m", "importing", 2);
    add.run("j2", "n", "teleporting", 1);
    expect(getGhesImportJobByMigrationId("m")).toEqual({
      id: "j1",
      migrationId: "m",
      phase: "importing",
      exporterJobId: null,
      archivePath: null,
      archiveSha256: null,
      ghesImportId: null,
      sourceWasArchived: null,
      failureReason: null,
      createdAt: "t0",
      updatedAt: "t1",
    });
    getDb().run("UPDATE ghes_import_jobs SET source_was_archived = 0 WHERE id = 'j1'");
    expect(getGhesImportJob("j1")?.sourceWasArchived).toBe(false);
    expect(getGhesImportJob("missing")).toBeNull();
    expect(failure(() => getGhesImportJob("j2"))).toBe(
      "Invalid GHES import job row j2: invalid phase",
    );
    expect(failure(getRecoverableGhesImportJobs)).toBe(
      "Invalid GHES import job row j2: invalid phase",
    );
    getDb().run("UPDATE ghes_import_jobs SET phase = 'pending', source_was_archived = 1");
    expect(getRecoverableGhesImportJobs().map((job) => [job.id, job.sourceWasArchived])).toEqual([
      ["j1", true],
      ["j2", true],
    ]);
  });

  test("reads identity decisions in source order and guards saved targets", () => {
    const api = "https://api.github.com";
    saveIdentityMappings(api, "acme", "ghe-migrator:gitlab", [
      {
        sourceIdentity: mappingKey("https://source/rest/api/1.0", "zed"),
        targetLogin: "Zed-Cloud",
      },
      {
        sourceIdentity: mappingKey("https://source/rest/api/1.0", "amy"),
        targetLogin: "amy-cloud",
      },
    ]);
    expect(listIdentityMappings(api, "ACME")).toEqual([
      {
        targetApiUrl: api,
        sourceOrigin: "https://source",
        targetOrg: null,
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: mappingKey("https://source/rest/api/1.0", "amy"),
        targetLogin: "amy-cloud",
        decision: "map",
        status: "approved",
      },
      {
        targetApiUrl: api,
        sourceOrigin: "https://source",
        targetOrg: null,
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: mappingKey("https://source/rest/api/1.0", "zed"),
        targetLogin: "Zed-Cloud",
        decision: "map",
        status: "approved",
      },
    ]);
    saveIdentityMappings(api, "acme", "ghe-migrator:gitlab", [
      {
        sourceIdentity: mappingKey("https://source/rest/api/1.0", "zed"),
        targetLogin: "zed-cloud",
      },
    ]);
    expect(() =>
      saveIdentityMappings(api, "acme", "ghe-migrator:gitlab", [
        { sourceIdentity: mappingKey("https://source/rest/api/1.0", "zed"), targetLogin: "other" },
      ]),
    ).toThrow("A different target is already saved for zed.");
    getDb().run(
      "UPDATE migration_identity_mappings SET status = 'invitation_sent' WHERE source_identity = ?",
      [mappingKey("https://source/rest/api/1.0", "amy")],
    );
    expect(() =>
      saveIdentityMappings(api, "acme", "ghe-migrator:gitlab", [
        {
          sourceIdentity: mappingKey("https://source/rest/api/1.0", "amy"),
          targetLogin: "amy-cloud",
        },
      ]),
    ).toThrow("An invitation for amy is already in progress or sent.");
  });

  test("exports metrics for executable rows only", () => {
    insert("a", { elapsed_seconds: 4 });
    insert("bb", { elapsed_seconds: "slow", batch_id: "b1", state: "unknown" });
    insert("svn", { source_provider: "svn" });
    const metrics = getMigrationMetrics();
    expect(metrics).toContain(
      'gh_migrate_migrations{source="github",target="ghec",mode="single",state="succeeded"} 1',
    );
    expect(metrics).toContain(
      'gh_migrate_migrations{source="github",target="ghec",mode="batch",state="other"} 1',
    );
    expect(metrics).toContain(
      'gh_migrate_migration_duration_observed_seconds{source="github",target="ghec",mode="single",state="succeeded"} 4',
    );
    expect(metrics).toContain(
      'gh_migrate_migration_duration_observations{source="github",target="ghec",mode="batch",state="other"} 0',
    );
    expect(metrics).not.toContain("svn");
  });

  test("prunes terminal history with its events and batch membership", () => {
    const db = getDb();
    insert("old", { batch_id: "b1", completed_at: "2026-01-01T00:00:00.000Z" });
    insert("live", { state: "running", started_at: "2026-01-01T00:00:00.000Z" });
    db.run(`INSERT INTO migration_batch_items (batch_id, source_org, source_repo, target_repo, migration_id)
      VALUES ('b1', 'acme', 'old', 'old', 'old')`);
    db.run(`INSERT INTO events (migration_id, event_type, payload, created_at)
      VALUES ('old', 'banner', '{}', 't'), ('live', 'banner', '{}', 't')`);
    const nowMs = Date.parse("2026-08-17T00:00:00.000Z");
    expect(pruneTerminalMigrationHistory(db, { nowMs, maxAgeDays: 0, maxRows: 0 })).toBe(0);
    expect(pruneTerminalMigrationHistory(db, { nowMs, maxAgeDays: 30, maxRows: 0 })).toBe(1);
    expect(db.query("SELECT id FROM migrations").all()).toEqual([{ id: "live" }]);
    expect(db.query("SELECT migration_id FROM events").all()).toEqual([{ migration_id: "live" }]);
    expect(db.query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({ n: 0 });
  });
});
