import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { closeStore, initStore } from "$lib/server/core/db";
import { getGhesImportJobByMigrationId, insertGhesImportJob } from "../database/import-jobs";
import { insertMigration } from "../database/migrations";
import { migrateStore } from "../database/schema";
import {
  __setGitLabToGhesDependenciesForTests,
  resumeGitLabToGhesMigration,
  runGitLabToGhesMigration,
} from "./gitlab-to-ghes";

let restore = () => {};

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(() => {
  restore();
  restore = () => {};
  closeStore();
});

function migration(): Migration {
  return {
    id: "gitlab-ghes",
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
    targetProfileId: "ghes",
    targetPlatform: "ghes",
    targetApiUrl: "https://ghes.example/api/v3",
    sourceOrg: "platform",
    sourceRepo: "service",
    targetOrg: "target",
    targetRepo: "service",
    state: "running",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: "{}",
  };
}

test("fails before export when the configured GitLab source changed", async () => {
  const record = migration();
  insertMigration(record);
  let workerCreated = false;
  restore = __setGitLabToGhesDependenciesForTests({
    getConfig: () =>
      ({
        profile: {
          apiUrl: record.targetApiUrl,
          webUrl: "https://ghes.example",
        },
      }) as never,
    getSourceClient: () =>
      ({
        apiUrl: "https://different.example/api/v4",
        isProjectArchived: async () => false,
        unarchiveProject: async () => {},
      }) as never,
    createWorker: () => {
      workerCreated = true;
      throw new Error("worker should not be created");
    },
  });

  const result = await runGitLabToGhesMigration({
    id: record.id,
    sourceProvider: "gitlab",
    emit: () => {},
  });

  expect(result.state).toBe("failed");
  expect(result.failureReason).toContain("Configured GitLab source URL changed");
  expect(workerCreated).toBe(false);
});

test("the GitLab recovery adapter cannot resume another provider's GHES job", () => {
  const record: Migration = { ...migration(), sourceProvider: "bitbucket-server" };
  restore = __setGitLabToGhesDependenciesForTests({
    getSourceClient: () => ({
      apiUrl: "https://gitlab.example/api/v4",
      isProjectArchived: async () => false,
      unarchiveProject: async () => {},
    }),
  });
  expect(() => resumeGitLabToGhesMigration(record, () => {})).toThrow(
    "Only GitLab-to-GHES migrations can use this recovery path",
  );
});

function seedExporting(record: Migration) {
  insertGhesImportJob({
    id: "live-export",
    migrationId: record.id,
    phase: "exporting",
    exporterJobId: "gh-migrate-gl-gitlab-ghes",
    archivePath: null,
    archiveSha256: null,
    ghesImportId: null,
    sourceWasArchived: false,
    failureReason: null,
    createdAt: record.startedAt,
    updatedAt: record.startedAt,
  });
}

const sourceClient = (apiUrl: string) => ({
  apiUrl,
  isProjectArchived: async () => false,
  unarchiveProject: async () => {
    throw new Error("must not unlock a source whose exporter may still run");
  },
});

test.each([
  [
    "target profile removed",
    () => {
      throw new TypeError("GHES target profile 'ghes' is not configured");
    },
    "https://gitlab.example/api/v4",
  ],
  [
    "target URL changed",
    () => ({ profile: { apiUrl: "https://other.example/api/v3" } }) as never,
    "https://gitlab.example/api/v4",
  ],
  [
    "source URL changed",
    () => ({ profile: { apiUrl: "https://ghes.example/api/v3" } }) as never,
    "https://other-gitlab.example/api/v4",
  ],
] as const)(
  "keeps a live exporter checkpoint for review when the %s",
  async (_case, getConfig, sourceApiUrl) => {
    const record = migration();
    insertMigration(record);
    seedExporting(record);
    let workerCreated = false;
    restore = __setGitLabToGhesDependenciesForTests({
      getConfig,
      getSourceClient: () => sourceClient(sourceApiUrl),
      createWorker: () => {
        workerCreated = true;
        throw new Error("worker should not be created");
      },
    });
    for (const execute of [
      () => resumeGitLabToGhesMigration(record, () => {}),
      () => runGitLabToGhesMigration({ id: record.id, sourceProvider: "gitlab", emit: () => {} }),
    ]) {
      const result = await execute();
      expect(result.state).toBe("reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        phase: "exporting",
        exporterJobId: "gh-migrate-gl-gitlab-ghes",
      });
    }
    expect(workerCreated).toBe(false);
  },
);

test("keeps a live exporter checkpoint for review when GitLab is no longer configured", async () => {
  const record = migration();
  insertMigration(record);
  seedExporting(record);
  restore = __setGitLabToGhesDependenciesForTests({
    getConfig: () => ({ profile: { apiUrl: record.targetApiUrl } }) as never,
    getSourceClient: () => {
      throw new Error("GitLab source is not configured");
    },
  });
  const result = await resumeGitLabToGhesMigration(record, () => {});
  expect(result.state).toBe("reconciliation_required");
  expect(getGhesImportJobByMigrationId(record.id)?.phase).toBe("exporting");
});
