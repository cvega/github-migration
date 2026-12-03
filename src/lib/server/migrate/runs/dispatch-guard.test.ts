import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Glob } from "bun";
import type { Migration } from "$lib/migrate/types";
import { TARGET_PLATFORMS } from "$lib/migration-target";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { BITBUCKET_CLOUD_API_URL, SOURCE_EDITIONS } from "$lib/source/editions";
import { getMigrationExecutor, matchSourceEdition, SOURCE_PROVIDERS } from "$lib/source-provider";
import { insertMigration } from "../database/migrations";
import { migrateStore } from "../database/schema";
import { getRegisteredMigrationExecutor } from "../executors/registry";
import { GHES_IMPORT_JOB_PHASES } from "../ghes/job";
import { confirmRestart, recoverOrphans, restart } from "../manager";

import { guardDispatch } from "./dispatch-guard";

// Offline: executors are replaced by recorders, and the network is disabled.

const ENV = {
  GHES_TARGET_ID: "ghes",
  GHES_TARGET_URL: "https://target.example.invalid/api/v3",
  GITHUB_SOURCE_TOKEN: "synthetic-source-auth",
  GHEC_TARGET_TOKEN: "synthetic-target-auth",
};
const saved = new Map<string, string | undefined>();
beforeEach(() => {
  for (const [key, value] of Object.entries(ENV)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  initStore(":memory:", [migrateStore, authStore]);
  getDb().run(
    "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','landing')",
  );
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
function recordImports(record: Migration = run("unused", "failed", null)) {
  const executor = getRegisteredMigrationExecutor(record);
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
      state: "reconciliation_required",
      github_migration_id: "RM_saved",
      failure_reason: "Saved destination is inconsistent: requestOptions is missing",
    });
    const refused = row("recovered");

    expect(() => restart("recovered", { targetRepoVisibility: "private" })).toThrow(
      "reconciliation_required",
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

const githubCloud = "https://api.github.com";
const githubServer = "https://source.example.invalid/api/v3";
const gitlabHosted = "https://gitlab.com/api/v4";
const gitlabServer = "https://gitlab.example.invalid/api/v4";
const bitbucket = "https://bitbucket.example.invalid/rest/api/1.0";
const sharedGhec = ["ghec_starting", "monitoring"];
const nativeGhec = ["source_export", "source_export_ready", "archive_upload", ...sharedGhec];

const routes = [
  ["github", githubCloud, "ghec", [...sharedGhec, "post_migration"]],
  ["github", "https://api.tenant.ghe.com", "ghec", [...sharedGhec, "post_migration"]],
  [
    "github",
    githubServer,
    "ghec",
    ["source_export", "archive_upload", ...sharedGhec, "post_migration"],
  ],
  ["gitlab", gitlabHosted, "ghec", nativeGhec],
  ["gitlab", gitlabServer, "ghec", nativeGhec],
  ["bitbucket-server", bitbucket, "ghec", nativeGhec],
  ["bitbucket-server", BITBUCKET_CLOUD_API_URL, "ghec", nativeGhec],
  ["gitlab", gitlabHosted, "ghes", ["source_export", ...GHES_IMPORT_JOB_PHASES]],
  ["gitlab", gitlabServer, "ghes", ["source_export", ...GHES_IMPORT_JOB_PHASES]],
  [
    "bitbucket-server",
    BITBUCKET_CLOUD_API_URL,
    "ghes",
    ["source_export", ...GHES_IMPORT_JOB_PHASES],
  ],
  ["bitbucket-server", bitbucket, "ghes", ["source_export", ...GHES_IMPORT_JOB_PHASES]],
] as const;

test("every supported source edition and target has interruption cases", () => {
  const expected = SOURCE_PROVIDERS.flatMap((provider) =>
    SOURCE_EDITIONS[provider]
      .filter((edition) => edition.support.status === "supported")
      .flatMap((edition) => {
        const sample = routes.find(
          ([family, url]) =>
            family === provider && matchSourceEdition(provider, url)?.id === edition.id,
        );
        if (!sample) throw new Error(`Missing interruption fixture for ${edition.id}`);
        return TARGET_PLATFORMS.filter((target) =>
          getMigrationExecutor(provider, target, sample[1]),
        ).map((target) => [edition.id, target].join("/"));
      }),
  );
  expect(
    routes
      .map(([provider, url, target]) => [matchSourceEdition(provider, url)?.id, target].join("/"))
      .sort(),
  ).toEqual(expected.sort());
});

for (const [sourceProvider, sourceApiUrl, targetPlatform, steps] of routes) {
  describe(`${sourceApiUrl} to ${targetPlatform} interrupted without a remote ID`, () => {
    describe.each(["missing", "saved"])("%s options", (options) => {
      test.each([...steps])("preserves %s for review", async (step) => {
        const record = {
          ...run("lost", "running", null),
          sourceProvider,
          sourceApiUrl,
          targetPlatform,
          targetProfileId: targetPlatform,
          requestOptions:
            options === "missing"
              ? null
              : JSON.stringify({
                  targetProfileId: targetPlatform,
                  targetOrg: "landing",
                  targetRepo: "widget",
                }),
          targetApiUrl:
            targetPlatform === "ghes" ? "https://target.example.invalid/api/v3" : githubCloud,
        };
        insertMigration(record);
        const job = targetPlatform === "ghes" && step !== "source_export";
        getDb().run("UPDATE migrations SET pipeline_step=?", [job ? null : step]);
        if (job)
          getDb().run(
            "INSERT INTO ghes_import_jobs(id,migration_id,phase,created_at,updated_at) VALUES ('job','lost',?,'','')",
            [step],
          );
        const jobs = () => getDb().query("SELECT * FROM ghes_import_jobs").all();
        const before = row(record.id);
        const checkpoint = jobs();
        using imports = recordImports(record);
        for (const entry of ["queue", "recovery"] as const)
          expect(guardDispatch(record, entry)).toMatchObject({
            executor: null,
            state: "reconciliation_required",
          });
        recoverOrphans();
        expect(row(record.id)).toEqual({
          ...before,
          state: "reconciliation_required",
          failure_reason: expect.any(String),
          completed_at: expect.any(String),
        });
        expect(() => restart(record.id, { targetRepoVisibility: "private" })).toThrow(
          "reconciliation_required",
        );
        await Bun.sleep(0);
        expect(jobs()).toEqual(checkpoint);
        expect(row(record.id).pipeline_step).toEqual(before.pipeline_step);
        expect(imports.starts).toBe(0);
      });
    });
  });
}

test("only an exact administrator confirmation permits rebuilding the interrupted cloud submission", async () => {
  insertMigration(run("lost", "running", null));
  getDb().run("UPDATE migrations SET pipeline_step='ghec_starting'");
  using imports = recordImports();
  recoverOrphans();
  expect(() => confirmRestart("lost", "landing/other")).toThrow("exactly match");
  expect(confirmRestart("lost", "landing/widget").state).toBe("failed");
  expect(row("lost").pipeline_step).toBe("ghec_starting");
  expect(restart("lost", { targetRepoVisibility: "private" }).state).toBe("pending");
  await Bun.sleep(0);
  expect(imports.starts).toBe(1);
});

test.each(["archive_upload", "ghec_starting"])(
  "restart preserves an unconfirmed %s even when the saved plan is valid",
  async (step) => {
    const migration = run("lost", "failed", null);
    migration.requestOptions = JSON.stringify({
      targetProfileId: "ghec",
      targetOrg: "landing",
      targetRepo: "widget",
    });
    insertMigration(migration);
    getDb().run("UPDATE migrations SET pipeline_step=? WHERE id='lost'", [step]);
    using imports = recordImports();
    expect(() => restart("lost", { targetRepoVisibility: "private" })).toThrow(
      "unresolved remote checkpoint",
    );
    expect(row("lost")).toMatchObject({
      state: "reconciliation_required",
      pipeline_step: step,
      request_options: migration.requestOptions,
    });
    expect(imports.starts).toBe(0);
    confirmRestart("lost", "landing/widget");
    restart("lost", { targetRepoVisibility: "private" });
    await Bun.sleep(0);
    expect(imports.starts).toBe(1);
  },
);

test("removing a queued destination prevents a fresh dispatch", () => {
  const queued = run("queued-org", "queued", null);
  queued.requestOptions = JSON.stringify({
    targetRepo: "widget",
    targetOrg: "landing",
    targetProfileId: "ghec",
    sourceApiUrl: queued.sourceApiUrl,
  });
  insertMigration(queued);
  expect(guardDispatch(queued, "queue").refusal).toBeNull();
  getDb().run("DELETE FROM target_organizations");
  expect(guardDispatch(queued, "queue")).toMatchObject({
    executor: null,
    state: "failed",
    refusal: expect.stringContaining("landing"),
  });
});

test("removing a destination before GHEC recovery stops an export before import and permits monitoring a saved import", () => {
  const exporting = {
    ...run("exported", "running", null),
    sourceProvider: "bitbucket-server" as const,
    sourceApiUrl: "https://bitbucket.example/rest/api/1.0",
  };
  exporting.requestOptions = JSON.stringify({
    targetProfileId: "ghec",
    targetOrg: "landing",
    targetRepo: "widget",
  });
  insertMigration(exporting);
  getDb().run(
    "UPDATE migrations SET pipeline_step='source_export_ready',source_export_id='saved-export' WHERE id='exported'",
  );
  const monitoring = { ...exporting, id: "monitor", githubMigrationId: "RM_saved" };
  insertMigration(monitoring);
  getDb().run("DELETE FROM target_organizations");
  expect(guardDispatch(exporting, "recovery")).toMatchObject({
    state: "reconciliation_required",
    executor: null,
    refusal: expect.stringContaining("landing"),
  });
  expect(row("exported").source_export_id).toBe("saved-export");
  expect(guardDispatch(monitoring, "recovery")).toMatchObject({
    refusal: null,
    migration: { githubMigrationId: "RM_saved" },
  });
});
