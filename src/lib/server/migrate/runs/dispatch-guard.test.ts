import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Glob } from "bun";
import type { Migration } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { insertMigration } from "../database/migrations";
import { migrateStore } from "../database/schema";
import { getRegisteredMigrationExecutor } from "../executors/registry";
import { recoverOrphans, restart } from "../manager";

// Offline: executors are replaced by recorders, and the network is disabled.

const ENV = { GH_SOURCE_PAT: "synthetic-source-auth", GH_TARGET_PAT: "synthetic-target-auth" };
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

/** A GitHub.com to GHEC run that holds a saved import ID but no saved options. */
function run(id: string, state: Migration["state"], githubMigrationId: string | null): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId,
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "landing",
    targetRepo: "widget",
    state,
    failureReason: state === "failed" ? "Import failed" : null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-11-01T00:00:00.000Z",
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: null,
  };
}

const row = (id: string) =>
  getDb().query("SELECT * FROM migrations WHERE id = ?").get(id) as Record<string, unknown>;

/** Counts every executor start and resume; a new import can only begin through one. */
function recordImports() {
  const executor = getRegisteredMigrationExecutor({ sourceProvider: "github" });
  const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled"));
  const runs = spyOn(executor, "run").mockImplementation(async () => {
    throw new Error("a fresh import must not start");
  });
  const resumes = spyOn(executor, "resume").mockImplementation(async () => {
    throw new Error("executor must not resume");
  });
  return {
    get starts() {
      return runs.mock.calls.length + resumes.mock.calls.length + network.mock.calls.length;
    },
    [Symbol.dispose]() {
      runs.mockRestore();
      resumes.mockRestore();
      network.mockRestore();
    },
  };
}

describe("a saved import ID without saved options", () => {
  test("recovery refuses the run and a private-visibility restart keeps the ID", async () => {
    insertMigration(run("recovered", "running", "RM_saved"));
    using imports = recordImports();

    recoverOrphans();
    await Bun.sleep(0);
    expect(row("recovered")).toMatchObject({
      state: "failed",
      github_migration_id: "RM_saved",
      failure_reason: "Saved destination is inconsistent: requestOptions is missing",
    });
    const refused = row("recovered");

    expect(() => restart("recovered", { targetRepoVisibility: "private" })).toThrow(
      "requestOptions is missing",
    );
    await Bun.sleep(0);
    expect(row("recovered")).toEqual(refused);
    expect(imports.starts).toBe(0);
  });

  test("a direct restart of an already-failed run is refused and keeps the ID", async () => {
    insertMigration(run("failed", "failed", "RM_saved"));
    const before = row("failed");
    using imports = recordImports();

    expect(() => restart("failed", { targetRepoVisibility: "private" })).toThrow(
      "requestOptions is missing",
    );
    await Bun.sleep(0);
    expect(row("failed")).toEqual(before);
    expect(imports.starts).toBe(0);
  });

  test("a failed run with no saved remote work still restarts from its columns", async () => {
    insertMigration(run("plain", "failed", null));
    using imports = recordImports();
    expect(restart("plain", { targetRepoVisibility: "private" }).state).toBe("pending");
    await Bun.sleep(0);
    expect(imports.starts).toBe(1);
  });
});

test("only the dispatch guard and the registry construct an executor", async () => {
  const allowed = new Set([
    "lib/server/migrate/executors/registry.ts",
    "lib/server/migrate/runs/dispatch-guard.ts",
  ]);
  const offenders: string[] = [];
  for await (const path of new Glob("**/*.{ts,svelte}").scan({ cwd: "src" })) {
    if (path.endsWith(".test.ts") || allowed.has(path)) continue;
    const source = await Bun.file(`src/${path}`).text();
    if (/\b(getExecutorForMigration|getRegisteredMigrationExecutor)\s*\(/.test(source))
      offenders.push(path);
  }
  expect(offenders).toEqual([]);
});
