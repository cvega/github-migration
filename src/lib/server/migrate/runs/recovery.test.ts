import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Migration } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { getEvents } from "../database/events";
import { getGhesImportJob } from "../database/import-jobs";
import { getMigration, getRecoverableMigrations, isGhesSlotHeld } from "../database/migrations";
import { insertSavedMigration as insertMigration } from "../database/saved-destination.fixture";
import { migrateStore } from "../database/schema";
import { confirmRestart, restart } from "../manager";
import { activeMigrationRuns } from "./active";
import { recoverMigrationRuns } from "./recovery";

function migration(id: string, state: Migration["state"]): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: state === "running" ? "remote-id" : null,
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "source",
    sourceRepo: id,
    targetOrg: "target",
    targetRepo: id,
    state,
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
    requestOptions:
      state === "queued"
        ? JSON.stringify({ sourceRepo: `source/${id}`, targetOrg: "target" })
        : null,
  };
}

const GHES_KEYS = [
  "GHES_TARGET_ID",
  "GHES_TARGET_URL",
  "GITHUB_SOURCE_TOKEN",
  "GITHUB_SOURCE_URL",
  "GITHUB_CLOUD_SOURCE_TOKEN",
] as const;
const priorGhes = new Map<string, string | undefined>();
beforeEach(() => {
  for (const key of GHES_KEYS) priorGhes.set(key, process.env[key]);
  initStore(":memory:", [migrateStore, authStore]);
});
afterEach(() => {
  closeStore();
  for (const [key, value] of priorGhes) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("migration recovery", () => {
  test("settles unreadable recovery candidates and preserves their checkpoints", () => {
    for (const state of ["running", "queued"] as const) insertMigration(migration(state, state));
    getDb().run("UPDATE migrations SET source_counts='unreadable'");
    recoverMigrationRuns({
      launchRecoveredPipeline: () => {
        throw new Error("unexpected launch");
      },
      drainQueue: () => {},
    });
    expect(
      getDb().query("SELECT state, github_migration_id FROM migrations ORDER BY id").all(),
    ).toEqual([
      { state: "failed", github_migration_id: null },
      { state: "reconciliation_required", github_migration_id: "remote-id" },
    ]);
  });

  test("recovering with only the sibling connection keeps the missing source's remote ID for review", () => {
    process.env.GITHUB_SOURCE_URL = "https://appliance.example";
    process.env.GITHUB_SOURCE_TOKEN = "self";
    delete process.env.GITHUB_CLOUD_SOURCE_TOKEN;
    for (const state of ["running", "queued"] as const) insertMigration(migration(state, state));
    insertMigration({
      ...migration("self", "running"),
      sourceApiUrl: "https://appliance.example/api/v3",
    });
    const resumed: string[] = [];
    recoverMigrationRuns({
      launchRecoveredPipeline(row) {
        resumed.push(row.id);
        return true;
      },
      drainQueue() {},
    });
    expect(resumed).toEqual(["self"]);
    expect(getMigration("running")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: "remote-id",
      failureReason: expect.stringContaining("GITHUB_CLOUD_SOURCE_*"),
    });
    expect(getMigration("queued")).toMatchObject({
      state: "failed",
      failureReason: expect.stringContaining("GITHUB_CLOUD_SOURCE_*"),
    });
  });

  test("revalidates stored TLS overrides before resuming queued or checkpointed jobs", () => {
    const sourceApiUrl = "https://source.example/api/v3";
    const priorPolicy = process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
    const priorSource = process.env.GITHUB_SOURCE_URL;
    try {
      process.env.GITHUB_SOURCE_URL = sourceApiUrl;
      process.env.GITHUB_SOURCE_TOKEN = "fixture";
      delete process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
      for (const state of ["running", "queued"] as const) {
        insertMigration({
          ...migration(state, state),
          sourceApiUrl,
          requestOptions: JSON.stringify({ noSslVerify: true }),
        });
      }
      for (const state of ["running", "queued"] as const) {
        insertMigration({
          ...migration(`wrong-source-${state}`, state),
          sourceApiUrl: "https://other.example/api/v3",
          requestOptions: JSON.stringify({ noSslVerify: true }),
        });
      }
      recoverMigrationRuns({
        launchRecoveredPipeline: () => {
          throw new Error("Unexpected recovery launch");
        },
        drainQueue: () => {},
      });
      expect(
        getDb()
          .query(
            "SELECT resource_id FROM audit_events WHERE json_extract(metadata, '$.operation')='recovery' AND json_extract(metadata, '$.outcome')='denied' ORDER BY resource_id",
          )
          .all(),
      ).toEqual([{ resource_id: "queued" }, { resource_id: "running" }]);
      for (const state of ["running", "queued"]) {
        expect(getMigration(`wrong-source-${state}`)?.failureReason).toContain("GITHUB_SOURCE_*");
      }
      expect(getMigration("running")).toMatchObject({
        state: "reconciliation_required",
        githubMigrationId: "remote-id",
        failureReason: expect.stringContaining("GITHUB_SOURCE_INSECURE_TLS_URLS"),
      });
      expect(getMigration("queued")).toMatchObject({
        state: "failed",
        failureReason: expect.stringContaining("GITHUB_SOURCE_INSECURE_TLS_URLS"),
      });
    } finally {
      if (priorPolicy === undefined) delete process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
      else process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = priorPolicy;
      if (priorSource === undefined) delete process.env.GITHUB_SOURCE_URL;
      else process.env.GITHUB_SOURCE_URL = priorSource;
    }
  });
  test.each(["gitlab", "bitbucket-server"] as const)(
    "%s never resumes a source export after the target accepted but the worker lost the ID",
    (provider) => {
      closeStore();
      const directory = mkdtempSync(join(tmpdir(), "accepted-import-"));
      const database = join(directory, "jobs.db");
      const ledger = join(directory, "accepted");
      const id = `${provider}-job`;
      try {
        initStore(database, [migrateStore]);
        insertMigration({
          ...migration(id, "running"),
          githubMigrationId: null,
          sourceProvider: provider,
          sourceApiUrl:
            provider === "gitlab"
              ? "https://gitlab.example/api/v4"
              : "https://bbs.example/rest/api/1.0",
          requestOptions: "{}",
        });
        getDb()
          .prepare(
            "UPDATE migrations SET pipeline_step='archive_upload', source_export_id=? WHERE id=?",
          )
          .run(provider === "gitlab" ? "gitlab" : "42", id);
        closeStore();
        const fixture = fileURLToPath(
          new URL("../../../../../tests/fixtures/crash-at-import.ts", import.meta.url),
        );
        const worker = Bun.spawnSync([process.execPath, fixture, database, ledger, id]);
        expect(worker.signalCode).toBe("SIGKILL");
        initStore(database, [migrateStore], { runStartupHooks: false });
        expect(
          getDb().query("SELECT pipeline_step, github_migration_id FROM migrations").get(),
        ).toEqual({ pipeline_step: "ghec_starting", github_migration_id: null });
        expect(getRecoverableMigrations()).toHaveLength(0);
        recoverMigrationRuns({
          validateScope: () => null,
          launchRecoveredPipeline: () => {
            throw new Error("A second submission was scheduled");
          },
          drainQueue: () => {},
        });
        expect(getMigration(id)?.state).toBe("reconciliation_required");
        expect(readFileSync(ledger, "utf8")).toBe(`${id}\n`);
      } finally {
        closeStore();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
  test("quarantines unsupported edition checkpoints before scope or dispatch", () => {
    for (const id of ["unstarted", "export", "import"]) {
      insertMigration({
        ...migration(id, id === "import" ? "running" : "queued"),
        sourceProvider: "bitbucket-server",
        sourceApiUrl: "https://dc.example/rest/api/1.0",
      });
    }
    getDb().run(
      "UPDATE migrations SET source_api_url='https://api.bitbucket.org/2.0', target_platform='ghes'",
    );
    getDb().run("UPDATE migrations SET source_export_id='saved' WHERE id='export'");
    recoverMigrationRuns({
      validateScope: () => {
        throw new Error("unexpected credential lookup");
      },
      launchRecoveredPipeline: () => {
        throw new Error("unexpected launch");
      },
      drainQueue: () => {},
    });
    expect(getMigration("unstarted")?.state).toBe("failed");
    expect(getMigration("import")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: "remote-id",
    });
    expect(
      getDb().query("SELECT state, source_export_id FROM migrations WHERE id='export'").get(),
    ).toEqual({ state: "reconciliation_required", source_export_id: "saved" });
  });
  test.each([
    [
      "a GitLab.com queued row with an appliance profile in its options and a saved import ID",
      {
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.com/api/v4",
        githubMigrationId: "remote-id",
        requestOptions: JSON.stringify({ sourceRepo: "source/q", targetProfileId: "ghes" }),
      },
      "reconciliation_required",
      "Saved destination is inconsistent: targetProfileId option names no configured destination",
    ],
    [
      "a queued GitHub row with a saved import ID",
      { githubMigrationId: "remote-id" },
      "reconciliation_required",
      expect.stringContaining("inconsistent"),
    ],
    [
      "a queued GitLab row whose saved options name another destination",
      {
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.example.invalid/api/v4",
        requestOptions: JSON.stringify({ sourceRepo: "source/q", targetProfileId: "ghes" }),
      },
      "failed",
      "Saved destination is inconsistent: targetProfileId option names no configured destination",
    ],
  ] as const)("holds %s without launching it", (_name, fields, state, failureReason) => {
    insertMigration({ ...migration("q", "queued"), ...fields });
    const launched: string[] = [];
    recoverMigrationRuns({
      launchRecoveredPipeline: (recovered) => {
        launched.push(recovered.id);
        return true;
      },
      drainQueue: () => {},
      validateScope: () => null,
    });
    expect(launched).toEqual([]);
    expect(activeMigrationRuns.takeQueued("q")).toBeUndefined();
    expect(getMigration("q")).toMatchObject({
      state,
      targetProfileId: "ghec",
      githubMigrationId: "githubMigrationId" in fields ? "remote-id" : null,
      failureReason,
    });
  });

  test("quarantines a cloud-target row that carries a GHES appliance checkpoint", () => {
    insertMigration({ ...migration("cloud", "running"), sourceProvider: "gitlab" });
    getDb()
      .prepare(`INSERT INTO ghes_import_jobs
        (id, migration_id, phase, exporter_job_id, created_at, updated_at)
        VALUES ('job', 'cloud', 'exporting', 'saved-export', '', '')`)
      .run();
    const launched: string[] = [];
    recoverMigrationRuns({
      launchRecoveredPipeline: (recovered) => {
        launched.push(recovered.id);
        return true;
      },
      drainQueue: () => {},
      validateScope: () => null,
    });
    expect(launched).toEqual([]);
    expect(getMigration("cloud")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: "remote-id",
    });
    expect(getGhesImportJob("job")).toMatchObject({ phase: "exporting" });
  });

  test("fails checkpointed work whose saved target is missing or changed and keeps its ID", () => {
    insertMigration({ ...migration("missing-target", "running"), targetProfileId: "retired" });
    insertMigration({
      ...migration("moved-target", "running"),
      targetApiUrl: "https://elsewhere.example/api/v3",
    });
    const launched: string[] = [];
    recoverMigrationRuns({
      launchRecoveredPipeline: (recovered) => {
        launched.push(recovered.id);
        return true;
      },
      drainQueue: () => {},
      validateScope: () => null,
    });
    expect(launched).toEqual([]);
    for (const id of ["missing-target", "moved-target"])
      expect(getMigration(id)).toMatchObject({
        state: "reconciliation_required",
        githubMigrationId: "remote-id",
        failureReason:
          id === "missing-target"
            ? "Saved destination is inconsistent: targetProfileId option names no configured destination"
            : "Saved destination is inconsistent: target_api_url column differs from the admitted destination",
      });
  });

  test("still enqueues an ordinary consistent queued row", () => {
    insertMigration({
      ...migration("plain", "queued"),
      requestOptions: JSON.stringify({ sourceRepo: "source/plain", targetProfileId: "ghec" }),
    });
    recoverMigrationRuns({
      launchRecoveredPipeline: () => true,
      drainQueue: () => {},
      validateScope: () => null,
    });
    expect(activeMigrationRuns.takeQueued("plain")).toBeDefined();
    expect(getMigration("plain")?.state).toBe("queued");
  });

  test.each(["https://gitlab.com/api/v4", "https://gitlab.example.invalid/api/v4"])(
    "recovers GitLab-to-GHES work from %s only through its saved checkpoint",
    (sourceApiUrl) => {
      const priorTarget = process.env.GHES_TARGET_URL;
      process.env.GHES_TARGET_URL = "https://ghes.example";
      const ghes = (id: string, state: Migration["state"]): Migration => ({
        ...migration(id, state),
        githubMigrationId: null,
        sourceProvider: "gitlab",
        sourceApiUrl,
        targetProfileId: "ghes",
        targetPlatform: "ghes",
        targetApiUrl: "https://ghes.example/api/v3",
      });
      for (const state of ["queued", "running", "cancelling"] as const) {
        insertMigration(ghes(state, state));
      }
      insertMigration(ghes("exporting", "running"));
      getDb()
        .prepare(`INSERT INTO ghes_import_jobs
        (id, migration_id, phase, exporter_job_id, created_at, updated_at)
        VALUES ('job', 'exporting', 'exporting', 'gh-migrate-gl-exporting', '', '')`)
        .run();
      const launched: string[] = [];
      recoverMigrationRuns({
        launchRecoveredPipeline: (recovered) => {
          launched.push(recovered.id);
          return true;
        },
        drainQueue: () => {},
        validateScope: () => null,
      });
      // Only the saved exporter checkpoint resumes; it is never replaced by a new export.
      expect(launched).toEqual(["exporting"]);
      expect(getGhesImportJob("job")).toMatchObject({
        phase: "exporting",
        exporterJobId: "gh-migrate-gl-exporting",
      });
      expect(activeMigrationRuns.takeQueued("queued")).toBeDefined();
      expect(getMigration("queued")?.state).toBe("queued");
      expect(getMigration("running")?.state).toBe("failed");
      expect(getMigration("cancelling")?.state).toBe("reconciliation_required");
      if (priorTarget === undefined) delete process.env.GHES_TARGET_URL;
      else process.env.GHES_TARGET_URL = priorTarget;
    },
  );

  test("requires review for checkpointed work when the executor is unavailable", () => {
    insertMigration(migration("active", "running"));
    insertMigration(migration("queued", "queued"));
    recoverMigrationRuns({
      hasExecutor: () => false,
      launchRecoveredPipeline: () => {
        throw new Error("Unexpected recovery launch");
      },
      drainQueue: () => {},
    });
    expect(() => restart("active", {})).toThrow(
      'Cannot restart migration in state "reconciliation_required"',
    );
    expect(getMigration("active")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: "remote-id",
      failureReason: expect.stringContaining("No executor"),
    });
    expect(getMigration("queued")?.state).toBe("failed");
    expect(confirmRestart("active", "target/active").state).toBe("failed");
  });

  test.each(["importing", "preparing"] as const)(
    "confirms an unsupported route in %s without discarding checkpoints or enabling restart",
    (phase) => {
      const id = "legacy";
      process.env.GHES_TARGET_ID = "enterprise";
      process.env.GHES_TARGET_URL = "https://ghes.example";
      insertMigration({
        ...migration(id, "running"),
        targetProfileId: "enterprise",
        targetPlatform: "ghes",
        targetApiUrl: "https://ghes.example/api/v3",
      });
      getDb()
        .prepare(`INSERT INTO ghes_import_jobs (id, migration_id, phase, ghes_import_id, created_at, updated_at)
        VALUES ('import', ?, ?, ?, '', '')`)
        .run(id, phase, phase === "preparing" ? null : "saved-import");
      const job = getGhesImportJob("import");
      recoverMigrationRuns({
        launchRecoveredPipeline: () => {
          throw new Error("Unexpected recovery launch");
        },
        drainQueue: () => {},
      });
      expect(() => restart(id, {})).toThrow("github cannot migrate to ghes");
      expect(() => confirmRestart(id, "target/wrong")).toThrow("exactly match");
      expect(getMigration(id)?.state).toBe("reconciliation_required");
      expect(isGhesSlotHeld()).toBe(true);
      expect(getEvents(id)).toHaveLength(0);

      expect(confirmRestart(id, "target/legacy").state).toBe("failed");
      expect(isGhesSlotHeld()).toBe(false);
      expect(getEvents(id).at(-1)).toMatchObject({
        eventType: "step",
        payload: { message: expect.stringContaining("execution remains unsupported") },
      });
      expect(() => restart(id, {})).toThrow("github cannot migrate to ghes");
      expect(getMigration(id)?.githubMigrationId).toBe("remote-id");
      expect(getGhesImportJob("import")).toEqual(job);
    },
  );

  test("resumes durable work and rebuilds queued env-auth requests", () => {
    insertMigration(migration("active", "running"));
    insertMigration(migration("queued", "queued"));
    const recovered: string[] = [];
    let drained = false;
    recoverMigrationRuns({
      launchRecoveredPipeline: (record) => {
        recovered.push(record.id);
        return true;
      },
      drainQueue: () => {
        drained = true;
      },
      hasExecutor: () => true,
      validateScope: () => null,
    });
    expect(recovered).toEqual(["active"]);
    expect(activeMigrationRuns.takeQueued("queued")).toMatchObject({
      sourceProvider: "github",
      sourceRepo: "source/queued",
      targetOrg: "target",
    });
    expect(drained).toBe(true);
  });

  test("fails queued work whose persisted options are invalid", () => {
    const record = migration("invalid", "queued");
    record.requestOptions = "not json";
    insertMigration(record);
    recoverMigrationRuns({
      launchRecoveredPipeline: () => false,
      drainQueue: () => {},
      hasExecutor: () => true,
      validateScope: () => null,
    });
    expect(getMigration(record.id)).toMatchObject({
      state: "failed",
      failureReason: "Saved destination is inconsistent: requestOptions is invalid",
    });
  });
});
