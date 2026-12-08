import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  getBatchListItem,
  getBatchMigrationsPaginated,
  getBatchSourceProviderValues,
  getBatchSummary,
  getRestartableBatchSourceProviderValues,
  listBatchItemsPaginated,
  searchBatchItemsPaginated,
} from "./batches";
import { insertMigration } from "./migrations";
import { migrateStore } from "./schema";

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(closeStore);

function migration(overrides: Partial<Migration>): Migration {
  const id = overrides.id ?? "migration";
  return {
    id,
    batchId: "batch-1",
    githubMigrationId: null,
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "acme",
    sourceRepo: id,
    targetOrg: "acme-cloud",
    targetRepo: id,
    state: "pending",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-08-17T12:00:00.000Z",
    completedAt: null,
    elapsedSeconds: null,
    authMode: null,
    requestOptions: null,
    ...overrides,
  };
}

describe("migration batch persistence", () => {
  test.each([
    ["gitlab", "https://gitlab.com/api/v4", "ghes", true],
    ["gitlab", "https://gitlab.example/api/v4", "ghes", true],
    ["bitbucket-server", "https://bitbucket.example", "ghes", true],
    ["bitbucket-server", "https://api.bitbucket.org/2.0", "ghes", false],
    ["gitlab", "https://gitlab.com/api/v4", "ghec", false],
    ["github", "https://api.github.com", "ghec", false],
  ] as const)(
    "saves grouping only on eligible batches from %s at %s to %s",
    (sourceProvider, sourceApiUrl, targetPlatform, eligible) => {
      const route = { sourceProvider, sourceApiUrl, targetPlatform };
      for (const choice of [undefined, false, true]) {
        const batchId = String(choice);
        insertMigration(migration({ ...route, batchId, id: batchId }), choice);
        insertMigration(migration({ ...route, batchId, id: batchId + "-next" }), !choice);
        getDb().query("DELETE FROM migrations WHERE id = ?").run(batchId);
        expect(getBatchSummary(batchId)?.groupRepositories).toBe(
          eligible ? (choice ?? true) : undefined,
        );
      }
      insertMigration(migration({ ...route, batchId: null, id: "single" }));
      getDb().run("DELETE FROM migrations");
      expect(getDb().query("SELECT * FROM ghes_batch_grouping").all()).toEqual([]);
    },
  );

  test("aggregates every durable state including reconciliation", () => {
    insertMigration(migration({ id: "alpha", state: "succeeded" }));
    insertMigration(migration({ id: "beta", state: "reconciliation_required" }));
    insertMigration(
      migration({
        id: "gamma",
        state: "failed",
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.example.com/api/v4",
      }),
    );
    expect(getBatchListItem("batch-1")).toMatchObject({
      totalCount: 3,
      succeededCount: 1,
      failedCount: 1,
      reconciliationRequiredCount: 1,
      mixedRoute: true,
    });
  });

  test("returns stable paged members and a full summary", () => {
    insertMigration(migration({ id: "beta", sourceRepo: "beta" }));
    insertMigration(migration({ id: "alpha", sourceRepo: "alpha" }));
    expect(getBatchMigrationsPaginated("batch-1", { page: 1, limit: 1 })).toMatchObject({
      total: 2,
      totalPages: 2,
      data: [{ sourceRepo: "alpha" }],
    });
    expect(getBatchSummary("batch-1")?.migrations.map(({ sourceRepo }) => sourceRepo)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  test("reports all and restartable source providers", () => {
    insertMigration(migration({ id: "github-failed", state: "failed" }));
    insertMigration(
      migration({
        id: "gitlab-running",
        state: "running",
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.example.com/api/v4",
      }),
    );
    expect(new Set(getBatchSourceProviderValues("batch-1"))).toEqual(new Set(["github", "gitlab"]));
    expect(getRestartableBatchSourceProviderValues("batch-1")).toEqual(["github"]);
  });

  test("paginates batches and searches matching member fields", () => {
    insertMigration(migration({ id: "widget_100%", batchId: "batch-1" }));
    insertMigration(
      migration({ id: "other", batchId: "batch-2", startedAt: "2026-08-17T13:00:00Z" }),
    );
    expect(listBatchItemsPaginated({ page: 1, limit: 1 })).toMatchObject({
      total: 2,
      totalPages: 2,
    });
    expect(searchBatchItemsPaginated({ page: 1, limit: 10, q: "widget_100%" }).data).toMatchObject([
      { id: "batch-1" },
    ]);
  });
});
