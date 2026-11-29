import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { insertGhesImportJob } from "../database/import-jobs";
import { insertMigration } from "../database/migrations";
import { migrateStore } from "../database/schema";
import { __setGitLabToGhecDependenciesForTests } from "../executors/gitlab-to-ghec";
import { __setGitLabToGhesDependenciesForTests } from "../executors/gitlab-to-ghes";
import { getRegisteredMigrationExecutor } from "../executors/registry";
import { recoverOrphans, restart } from "../manager";
import { activeMigrationRuns } from "./active";
import { drainMigrationQueue } from "./queue";

const ENV = {
  GITLAB_SOURCE_API_URL: "https://gitlab.com",
  GITLAB_SOURCE_PAT: "synthetic-source-auth",
  GH_TARGET_PAT: "synthetic-target-auth",
  ARCHIVE_DIR: "/archives",
  GHES_TARGET_API_URL: "https://ghes.example.invalid",
};
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  initStore(":memory:", [migrateStore, authStore]);
});
afterEach(() => {
  closeStore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function migration(id: string, state: Migration["state"], options: object): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.com/api/v4",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "landing",
    targetRepo: "widget",
    state,
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-11-01T00:00:00.000Z",
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: JSON.stringify({ sourceRepo: "acme/widget", ...options }),
  };
}

type Row = Record<string, unknown>;
const row = (id: string) => getDb().query("SELECT * FROM migrations WHERE id = ?").get(id) as Row;
const jobs = () => getDb().query("SELECT * FROM ghes_import_jobs ORDER BY id").all();

/** Records every source and target access the GitLab executors and the network could make. */
function instrument() {
  const calls: string[] = [];
  const network = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Provider network is disabled"),
  );
  const deny = (name: string) => () => {
    calls.push(name);
    throw new Error(`${name} must not be reached`);
  };
  const restoreGhec = __setGitLabToGhecDependenciesForTests({
    getSourceClient: deny("ghec source client"),
    resolveTargetAuth: deny("ghec target auth"),
    createClients: deny("ghec target clients"),
  });
  const restoreGhes = __setGitLabToGhesDependenciesForTests({
    getSourceClient: deny("ghes source client"),
    getConfig: deny("ghes target config"),
    createWorker: deny("ghes exporter"),
    createSshClient: deny("ghes appliance"),
  });
  const executors = (["ghec", "ghes"] as const).flatMap((targetPlatform) => {
    const executor = getRegisteredMigrationExecutor({ sourceProvider: "gitlab", targetPlatform });
    return [
      spyOn(executor, "run").mockImplementation(deny(`${targetPlatform} run`)),
      spyOn(executor, "resume").mockImplementation(deny(`${targetPlatform} resume`)),
    ];
  });
  return {
    get calls() {
      return [...calls, ...network.mock.calls.map(() => "network")];
    },
    [Symbol.dispose]() {
      for (const spy of executors) spy.mockRestore();
      restoreGhes();
      restoreGhec();
      network.mockRestore();
    },
  };
}

function expectOnlyOutcomeRecorded(before: Row, id: string, cause: string) {
  const after = row(id);
  expect(after).toMatchObject({ state: "failed", failure_reason: cause });
  expect(after.completed_at).toBeString();
  // Saved options, remote IDs and checkpoints are exactly as they were.
  const { state: _s, failure_reason: _f, completed_at: _c, ...rest } = after;
  const { state: _bs, failure_reason: _bf, completed_at: _bc, ...expected } = before;
  expect(rest).toEqual(expected);
}

test.each([
  [
    "queued with an appliance profile in its options and a saved import ID",
    migration("queued-profile", "queued", { targetOrg: "landing", targetProfileId: "ghes" }),
    "Saved destination is inconsistent: targetProfileId differs from the admitted destination",
  ],
  [
    "queued without a saved target organization",
    migration("queued-missing", "queued", { targetProfileId: "ghec" }),
    "Saved destination is inconsistent: targetOrg is missing",
  ],
  [
    "running with a saved import ID and another saved organization",
    migration("running-org", "running", { targetOrg: "elsewhere", targetProfileId: "ghec" }),
    "Saved destination is inconsistent: targetOrg differs from the admitted destination",
  ],
  [
    "running without any saved options",
    { ...migration("running-none", "running", {}), requestOptions: null },
    "Saved destination is inconsistent: requestOptions is missing",
  ],
] as const)(
  "startup recovery fails a run %s before any provider access",
  (_case, record, cause) => {
    insertMigration({ ...record, githubMigrationId: "remote-id" });
    insertGhesImportJob({
      id: "unrelated-checkpoint",
      migrationId: record.id,
      phase: "exporting",
      exporterJobId: "saved-export",
      archivePath: null,
      archiveSha256: null,
      ghesImportId: "saved-guid",
      sourceWasArchived: true,
      failureReason: null,
      createdAt: record.startedAt,
      updatedAt: record.startedAt,
    });
    const before = row(record.id);
    const checkpoints = jobs();
    using providers = instrument();

    recoverOrphans();

    expectOnlyOutcomeRecorded(before, record.id, cause);
    expect(row(record.id).github_migration_id).toBe("remote-id");
    expect(jobs()).toEqual(checkpoints);
    expect(activeMigrationRuns.takeQueued(record.id)).toBeUndefined();
    expect(activeMigrationRuns.isActive(record.id)).toBe(false);
    expect(providers.calls).toEqual([]);
  },
);

test("the queue fails a contradictory queued run at dispatch without launching it", () => {
  const record = migration("drained", "queued", {
    targetOrg: "landing",
    targetRepo: "other-name",
    targetProfileId: "ghec",
  });
  insertMigration(record);
  const before = row(record.id);
  activeMigrationRuns.enqueue(record.id, { sourceRepo: "acme/widget", targetOrg: "landing" });
  using providers = instrument();
  const launched: string[] = [];

  drainMigrationQueue((id) => {
    launched.push(id);
    return true;
  });

  expect(launched).toEqual([]);
  expectOnlyOutcomeRecorded(
    before,
    record.id,
    "Saved destination is inconsistent: targetRepo differs from the admitted destination",
  );
  expect(providers.calls).toEqual([]);
});

test("a consistent queued run is still dispatched", () => {
  insertMigration(
    migration("consistent", "queued", { targetOrg: "landing", targetRepo: "widget" }),
  );
  activeMigrationRuns.enqueue("consistent", { sourceRepo: "acme/widget", targetOrg: "landing" });
  const launched: string[] = [];
  drainMigrationQueue((id) => {
    launched.push(id);
    return true;
  });
  expect(launched).toEqual(["consistent"]);
});

test("a run failed for its saved destination cannot be restarted into a fresh import", () => {
  const record = migration("failed-org", "running", { targetOrg: "elsewhere" });
  insertMigration({ ...record, githubMigrationId: "remote-id" });
  using providers = instrument();
  recoverOrphans();
  const before = row(record.id);
  expect(() => restart(record.id, { targetRepoVisibility: "private" })).toThrow(
    "Saved destination is inconsistent: targetOrg differs from the admitted destination",
  );
  expect(row(record.id)).toEqual(before);
  expect(providers.calls).toEqual([]);
});
