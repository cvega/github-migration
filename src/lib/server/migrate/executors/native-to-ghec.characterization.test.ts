import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import type { GitHubClients } from "$lib/server/core/github";
import {
  getMigration,
  insertMigration,
  updateCheckpoint,
  updateGitLabExportCheckpoint,
  updateSourceExportCheckpoint,
} from "../database/migrations";
import { migrateStore } from "../database/schema";
import { MigrationRetired } from "../runs/retirement";
import { serializeRequestOptions } from "../validate";
import type { executeArchiveToGhec } from "./archive-to-ghec";
import {
  __setBitbucketToGhecDependenciesForTests,
  resumeBitbucketToGhecMigration,
  runBitbucketToGhecMigration,
} from "./bitbucket-to-ghec";
import {
  __setGitLabToGhecDependenciesForTests,
  resumeGitLabToGhecMigration,
  runGitLabToGhecMigration,
} from "./gitlab-to-ghec";

// Characterization of the native (GitLab and Bitbucket Server) to GHEC
// pipeline: durable checkpoint order around every remote write, the
// classification of every failure window on start and resume, and the
// recovery refusals. These pin current behavior before the two executors share
// one pipeline. All provider and target calls are synthetic.

type ExportState = "running" | "finished" | "failed";
type ImportInput = Parameters<typeof executeArchiveToGhec>[0];

interface Scenario {
  ops: string[];
  steps: string[];
  exportStates: ExportState[];
  startExport: () => Promise<void>;
  checkpoint: (step: string) => void;
  executeImport: (input: ImportInput) => Promise<Migration>;
  orgExists: boolean;
  uploadFails: boolean;
  abortResult: boolean | Error;
  definitive: boolean;
  archivePath: string;
  onWait: () => void;
  monitor: (migration: Migration, id: string) => Promise<Migration>;
}

const NATIVE_FAILURE =
  "Native migration failed before target import; check source export and target configuration";
const SOURCE_UNKNOWN = "Source export outcome is unknown; check the source before restarting";
const IMPORT_UNKNOWN = "GHEC import outcome is unknown; check the target before restarting";
const CANCEL_UNCONFIRMED =
  "GHEC cancellation could not be confirmed; check the target before restarting";

const clients = {
  target: { name: "target" },
  targetGraphql: { name: "graphql" },
  getTargetToken: async () => "inert-target-token",
} as unknown as GitHubClients;

const providers = [
  {
    provider: "gitlab" as const,
    apiUrl: "https://gitlab.example/api/v4",
    exportId: "gitlab",
    archiveName: (migrationId: string) => `GitLab_export_${migrationId}.tar.gz`,
    sourceRepoUrl: "https://gitlab.example/acme/widget",
    metadataArchiveUrl: "",
    started: "GitLab export started",
    uploading: "Uploading GitLab archive to GitHub storage",
    progress: "GitLab export status: started",
    completed: "GitLab export completed",
    resumed: "Resuming GitLab export",
    run: runGitLabToGhecMigration,
    resume: resumeGitLabToGhecMigration,
    saveExport: (id: string, step: "source_export" | "source_export_ready") =>
      updateGitLabExportCheckpoint(id, step),
    install(scenario: Scenario) {
      return __setGitLabToGhecDependenciesForTests({
        ...common(scenario),
        getSourceClient: () => ({
          apiUrl: "https://gitlab.example/api/v4",
          startProjectExport: async (path) => {
            scenario.ops.push(`export-start:${path}`);
            await scenario.startExport();
          },
          getProjectExport: async () => {
            const state = scenario.exportStates.shift() ?? "finished";
            scenario.ops.push(`export-poll:${state}`);
            return { state: state === "running" ? "started" : state };
          },
          downloadProjectExport: async () => {},
        }),
        downloadArchive: async (_client, path) => {
          scenario.ops.push(`download:${path}`);
          await Bun.write(scenario.archivePath, "archive");
          return scenario.archivePath;
        },
        updateGitLabExportCheckpoint: (id, step) => {
          scenario.ops.push(`checkpoint:${step}:gitlab`);
          scenario.checkpoint(step);
          updateGitLabExportCheckpoint(id, step);
        },
      });
    },
  },
  {
    provider: "bitbucket-server" as const,
    apiUrl: "https://bitbucket.example/rest/api/1.0",
    exportId: "41",
    archiveName: () => "Bitbucket_export_41.tar",
    sourceRepoUrl: "https://bitbucket.example/projects/acme/repos/widget/browse",
    metadataArchiveUrl: "https://not-used",
    started: "Bitbucket export 41 started",
    uploading: "Uploading Bitbucket archive to GitHub storage",
    progress: "Bitbucket export 50%",
    completed: "Bitbucket export 41 completed",
    resumed: "Resuming Bitbucket export 41",
    run: runBitbucketToGhecMigration,
    resume: resumeBitbucketToGhecMigration,
    saveExport: (id: string, step: "source_export" | "source_export_ready") =>
      updateSourceExportCheckpoint(id, step, "41"),
    install(scenario: Scenario) {
      return __setBitbucketToGhecDependenciesForTests({
        ...common(scenario),
        getSourceClient: () => ({
          apiUrl: "https://bitbucket.example/rest/api/1.0",
          startRepositoryExport: async (project, repo) => {
            scenario.ops.push(`export-start:${project}/${repo}`);
            await scenario.startExport();
            return "41";
          },
          getRepositoryExport: async (exportId) => {
            const state = scenario.exportStates.shift() ?? "finished";
            scenario.ops.push(`export-poll:${state}`);
            return {
              id: exportId,
              state: ({ running: "RUNNING", finished: "COMPLETED", failed: "FAILED" } as const)[
                state
              ],
              message: "",
              percentage: 50,
            };
          },
        }),
        downloadArchive: async (exportId) => {
          scenario.ops.push(`download:${exportId}`);
          await Bun.write(scenario.archivePath, "archive");
          return scenario.archivePath;
        },
        updateSourceExportCheckpoint: (id, step, exportId) => {
          scenario.ops.push(`checkpoint:${step}:${exportId}`);
          scenario.checkpoint(step);
          updateSourceExportCheckpoint(id, step, exportId);
        },
      });
    },
  },
];

function common(scenario: Scenario) {
  return {
    requireTargetProfile: () => ({
      id: "ghec",
      platform: "ghec" as const,
      displayName: "GHEC",
      apiUrl: "https://api.github.com",
      webUrl: "https://github.com",
      organizations: [],
    }),
    resolveTargetAuth: () => ({ token: "inert-target-token" }),
    createClients: () => {
      scenario.ops.push("target-clients");
      return clients;
    },
    doesOrgExist: async () => scenario.orgExists,
    doesRepoExist: async () => false,
    updateCheckpoint: (...args: Parameters<typeof updateCheckpoint>) => {
      scenario.ops.push(`checkpoint:${args[1]}`);
      updateCheckpoint(...args);
    },
    getOrgDatabaseId: async () => {
      scenario.ops.push("org-id");
      return "4242";
    },
    uploadArchive: async (_file: unknown, name: string) => {
      scenario.ops.push(`upload:${name}`);
      if (scenario.uploadFails) throw new Error("inert upload diagnostic");
      return "gei://archive";
    },
    createMigrationSource: async () => "SOURCE",
    executeArchiveToGhec: async (input: ImportInput) => {
      scenario.ops.push("import");
      return scenario.executeImport(input);
    },
    monitorGhecMigration: async (_clients: unknown, migration: Migration, id: string) => {
      scenario.ops.push(`monitor:${id}`);
      return scenario.monitor(migration, id);
    },
    abortMigration: async (_graphql: unknown, id: string) => {
      scenario.ops.push(`abort:${id}`);
      if (scenario.abortResult instanceof Error) throw scenario.abortResult;
      return scenario.abortResult;
    },
    isDefinitiveApiError: () => scenario.definitive,
    wait: async () => {
      scenario.ops.push("wait");
      scenario.onWait();
    },
  };
}

function scenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    ops: [],
    steps: [],
    exportStates: ["running", "finished"],
    startExport: async () => {},
    checkpoint: () => {},
    executeImport: async ({ migration }) => {
      migration.githubMigrationId = "RM_1";
      migration.state = "succeeded";
      return migration;
    },
    orgExists: true,
    uploadFails: false,
    abortResult: true,
    definitive: false,
    archivePath: join(tmpdir(), `native-characterization-${Bun.randomUUIDv7()}.tar`),
    onWait: () => {},
    monitor: async (migration) => ({ ...migration, state: "succeeded" }),
    ...overrides,
  };
}

function stored(
  provider: (typeof providers)[number]["provider"],
  apiUrl: string,
  id: string,
): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: provider,
    sourceApiUrl: apiUrl,
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "cloud",
    targetRepo: "widget",
    targetProfileId: "ghec",
    targetApiUrl: "https://api.github.com",
    targetPlatform: "ghec",
    state: "running",
    startedAt: new Date(Date.now() - 1_000).toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    sourceSizeKb: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    migrationLogUrl: null,
    failureReason: null,
    authMode: "env-pat",
    requestOptions: serializeRequestOptions({
      sourceProvider: provider,
      sourceApiUrl: apiUrl,
      sourceRepo: "acme/widget",
      targetProfileId: "ghec",
      targetOrg: "cloud",
      targetRepo: "widget",
      skipReleases: true,
      targetRepoVisibility: "internal",
    }),
  };
}

let restore = () => {};
beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(() => {
  restore();
  restore = () => {};
  closeStore();
});

function durable(id: string) {
  return getMigration(id);
}

function pipelineStep(id: string): unknown {
  return getDb().query("SELECT pipeline_step FROM migrations WHERE id = ?").get(id);
}

describe.each(providers)("$provider to GHEC", (provider) => {
  function start(
    current: Scenario,
    options: { signal?: AbortSignal; emit?: (event: MigrationEvent) => void } = {},
  ) {
    restore = provider.install(current);
    const record = stored(provider.provider, provider.apiUrl, "native-start");
    insertMigration({ ...record, requestOptions: null, authMode: null });
    return provider.run({
      id: record.id,
      sourceProvider: provider.provider,
      sourceRepo: "acme/widget",
      targetOrg: "cloud",
      signal: options.signal,
      emit:
        options.emit ??
        ((event) => {
          if (event.eventType === "step") current.steps.push(event.payload.message);
        }),
    });
  }

  function resume(current: Scenario, record: Migration, signal?: AbortSignal) {
    restore = provider.install(current);
    return provider.resume(
      record,
      (event) => {
        if (event.eventType === "step") current.steps.push(event.payload.message);
      },
      signal,
    );
  }

  describe("start", () => {
    test("checkpoints each window before its remote write and imports the downloaded archive", async () => {
      let imported: ImportInput | undefined;
      const current = scenario({
        executeImport: async (input) => {
          imported = input;
          input.migration.githubMigrationId = "RM_1";
          input.migration.state = "succeeded";
          return input.migration;
        },
      });
      const result = await start(current);
      expect(result.state).toBe("succeeded");
      expect(current.ops).toEqual([
        "target-clients",
        "checkpoint:preflight",
        "checkpoint:source_export",
        "export-start:acme/widget",
        `checkpoint:source_export:${provider.exportId}`,
        "export-poll:running",
        "wait",
        "export-poll:finished",
        `checkpoint:source_export_ready:${provider.exportId}`,
        `download:${provider.provider === "gitlab" ? "acme/widget" : "41"}`,
        "org-id",
        "checkpoint:archive_upload",
        `upload:${provider.archiveName(result.id)}`,
        "import",
      ]);
      expect(current.steps).toEqual([
        provider.started,
        provider.progress,
        provider.completed,
        provider.uploading,
      ]);
      expect(imported).toMatchObject({
        sourceRepoUrl: provider.sourceRepoUrl,
        sourceToken: "not-used",
        targetToken: "inert-target-token",
        gitArchiveUrl: "gei://archive",
        metadataArchiveUrl: provider.metadataArchiveUrl,
      });
      expect(imported?.markRemoteStartMayHaveSucceeded).toBeFunction();
      expect(durable(result.id)).toMatchObject({ authMode: "env-pat" });
      expect(pipelineStep(result.id)).toEqual({ pipeline_step: "archive_upload" });
      expect(existsSync(current.archivePath)).toBe(false);
    });

    test("refuses request-scoped source credentials before any remote call", async () => {
      const current = scenario();
      restore = provider.install(current);
      await expect(
        provider.run({
          sourceProvider: provider.provider,
          sourceRepo: "acme/widget",
          targetOrg: "cloud",
          sourceToken: "inert-request-token",
          emit: () => {},
        }),
      ).rejects.toThrow("source credentials must be configured on the server");
      expect(current.ops).toEqual([]);
    });

    test("fails before exporting when the target organization is missing", async () => {
      const current = scenario({ orgExists: false });
      const result = await start(current);
      expect(result).toMatchObject({ state: "failed", failureReason: NATIVE_FAILURE });
      expect(result.completedAt).not.toBeNull();
      expect(result.elapsedSeconds).toBeGreaterThanOrEqual(0);
      expect(current.ops).toEqual(["target-clients", "checkpoint:preflight"]);
    });

    test.each([
      { name: "a definitive rejection", definitive: true, state: "failed", reason: NATIVE_FAILURE },
      {
        name: "a lost response",
        definitive: false,
        state: "reconciliation_required",
        reason: SOURCE_UNKNOWN,
      },
    ])("classifies an export start failing with $name", async ({ definitive, state, reason }) => {
      const current = scenario({
        definitive,
        startExport: async () => {
          throw new Error("inert source diagnostic");
        },
      });
      const result = await start(current);
      expect(result).toMatchObject({ state, failureReason: reason });
      expect(current.ops.at(-1)).toBe("export-start:acme/widget");
      expect(durable(result.id)?.state).toBe("running");
    });

    test("holds an acknowledged export whose checkpoint could not be saved", async () => {
      const current = scenario({
        checkpoint: () => {
          throw new Error("disk full");
        },
      });
      const result = await start(current);
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: SOURCE_UNKNOWN,
      });
      expect(current.ops.slice(-2)).toEqual([
        "export-start:acme/widget",
        `checkpoint:source_export:${provider.exportId}`,
      ]);
    });

    test("treats a failed notification after the saved export as a definite local failure", async () => {
      const current = scenario();
      const result = await start(current, {
        emit: (event) => {
          if (event.eventType === "step" && event.payload.message === provider.started)
            throw new Error("event store unavailable");
        },
      });
      expect(result).toMatchObject({ state: "failed", failureReason: NATIVE_FAILURE });
      expect(current.ops.at(-1)).toBe(`checkpoint:source_export:${provider.exportId}`);
    });

    test("fails without downloading when the source export fails", async () => {
      const current = scenario({ exportStates: ["failed"] });
      const result = await start(current);
      expect(result).toMatchObject({ state: "failed", failureReason: NATIVE_FAILURE });
      expect(current.ops.at(-1)).toBe("export-poll:failed");
    });

    test("holds the import once the archive upload began and still removes the archive", async () => {
      const current = scenario({ uploadFails: true });
      const result = await start(current);
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: IMPORT_UNKNOWN,
      });
      expect(current.ops.slice(-2)).toEqual([
        "checkpoint:archive_upload",
        `upload:${provider.archiveName(result.id)}`,
      ]);
      expect(existsSync(current.archivePath)).toBe(false);
    });

    test("an operator cancel before any target write settles cancelled without a reason", async () => {
      const controller = new AbortController();
      const current = scenario({
        exportStates: ["running", "running"],
        onWait: () => controller.abort(new Error("Operator cancelled")),
      });
      const result = await start(current, { signal: controller.signal });
      expect(result).toMatchObject({ state: "cancelled", failureReason: null });
      expect(result.completedAt).not.toBeNull();
      expect(current.ops.filter((op) => op.startsWith("abort"))).toEqual([]);
    });

    test.each([
      { outcome: true, state: "cancelled", reason: null },
      { outcome: false, state: "reconciliation_required", reason: CANCEL_UNCONFIRMED },
      {
        outcome: new Error("unavailable"),
        state: "reconciliation_required",
        reason: CANCEL_UNCONFIRMED,
      },
    ])(
      "an operator cancel after the import ID asks the target to abort (confirmed: $outcome)",
      async ({ outcome, state, reason }) => {
        const controller = new AbortController();
        const current = scenario({
          abortResult: outcome,
          executeImport: async ({ migration, markRemoteStartMayHaveSucceeded }) => {
            markRemoteStartMayHaveSucceeded?.(true);
            migration.githubMigrationId = "RM_9";
            controller.abort(new Error("Operator cancelled"));
            throw controller.signal.reason;
          },
        });
        const result = await start(current, { signal: controller.signal });
        expect(result).toMatchObject({ state, failureReason: reason, githubMigrationId: "RM_9" });
        expect(current.ops.at(-1)).toBe("abort:RM_9");
      },
    );

    test("a server retirement after the import ID holds it without cancelling the target", async () => {
      const controller = new AbortController();
      const current = scenario({
        executeImport: async ({ migration }) => {
          migration.githubMigrationId = "RM_9";
          controller.abort(new MigrationRetired());
          throw controller.signal.reason;
        },
      });
      const result = await start(current, { signal: controller.signal });
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: IMPORT_UNKNOWN,
      });
      expect(current.ops.at(-1)).toBe("import");
    });
  });

  describe("resume", () => {
    test("reconnects to a saved import ID without touching the source", async () => {
      const current = scenario();
      const record = {
        ...stored(provider.provider, provider.apiUrl, "native-resume"),
        githubMigrationId: "RM_5",
      };
      insertMigration(record);
      const result = await resume(current, record);
      expect(result.state).toBe("succeeded");
      expect(current.ops).toEqual(["target-clients", "monitor:RM_5"]);
      expect(current.steps).toEqual(["Reconnecting to in-flight migration RM_5"]);
    });

    test("holds a saved import ID whose monitor fails", async () => {
      const current = scenario({
        monitor: async () => {
          throw new Error("inert monitor diagnostic");
        },
      });
      const record = {
        ...stored(provider.provider, provider.apiUrl, "native-resume"),
        githubMigrationId: "RM_5",
      };
      insertMigration(record);
      const result = await resume(current, record);
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: IMPORT_UNKNOWN,
        githubMigrationId: "RM_5",
      });
      expect(current.ops).toEqual(["target-clients", "monitor:RM_5"]);
    });

    test.each([null, "archive_upload"] as const)(
      "refuses to resume without a confirmed pre-import export (step %s)",
      async (step) => {
        const current = scenario();
        const record = stored(provider.provider, provider.apiUrl, "native-resume");
        insertMigration(record);
        if (step) {
          provider.saveExport(record.id, "source_export_ready");
          updateCheckpoint(record.id, step);
        }
        const result = await resume(current, record);
        expect(result).toMatchObject({
          state: "reconciliation_required",
          failureReason:
            "No confirmed pre-import export checkpoint; check the target before restarting",
        });
        expect(result.completedAt).not.toBeNull();
        expect(current.ops).toEqual([]);
      },
    );

    test("refuses to resume an export without the approved import options", async () => {
      const current = scenario();
      const record = {
        ...stored(provider.provider, provider.apiUrl, "native-resume"),
        requestOptions: null,
      };
      insertMigration(record);
      provider.saveExport(record.id, "source_export");
      const result = await resume(current, record);
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason:
          "Approved import options are missing; review the plan and target before restarting",
      });
      expect(current.ops).toEqual([]);
    });

    test("refuses to resume an export recorded against a different source URL", async () => {
      const current = scenario();
      const record = stored(provider.provider, `${provider.apiUrl}/other`, "native-resume");
      insertMigration(record);
      provider.saveExport(record.id, "source_export_ready");
      const result = await resume(current, record);
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: "Configured source URL changed since submission; check the recorded export",
      });
      expect(current.ops).toEqual(["target-clients"]);
    });

    test("continues a confirmed export with the approved options and never exports again", async () => {
      let imported: ImportInput | undefined;
      const current = scenario({
        exportStates: ["finished"],
        executeImport: async (input) => {
          imported = input;
          input.migration.state = "succeeded";
          return input.migration;
        },
      });
      const record = stored(provider.provider, provider.apiUrl, "native-resume");
      insertMigration(record);
      provider.saveExport(record.id, "source_export_ready");
      const result = await resume(current, record);
      expect(result.state).toBe("succeeded");
      expect(current.ops).toEqual([
        "target-clients",
        "export-poll:finished",
        `checkpoint:source_export_ready:${provider.exportId}`,
        `download:${provider.provider === "gitlab" ? "acme/widget" : "41"}`,
        "org-id",
        "checkpoint:archive_upload",
        `upload:${provider.archiveName(record.id)}`,
        "import",
      ]);
      expect(current.steps).toEqual([provider.resumed, provider.completed, provider.uploading]);
      expect(imported?.request).toMatchObject({
        skipReleases: true,
        targetRepoVisibility: "internal",
        targetOrg: "cloud",
      });
      expect(pipelineStep(record.id)).toEqual({ pipeline_step: "archive_upload" });
    });

    test.each([
      {
        name: "the upload began",
        uploadFails: true,
        exportStates: ["finished"],
        state: "reconciliation_required",
        reason: IMPORT_UNKNOWN,
      },
      {
        name: "the source export failed",
        uploadFails: false,
        exportStates: ["failed"],
        state: "failed",
        reason: NATIVE_FAILURE,
      },
    ] as const)(
      "classifies a resumed export that stops after $name",
      async ({ uploadFails, exportStates, state, reason }) => {
        const current = scenario({ uploadFails, exportStates: [...exportStates] });
        const record = stored(provider.provider, provider.apiUrl, "native-resume");
        insertMigration(record);
        provider.saveExport(record.id, "source_export");
        const result = await resume(current, record);
        expect(result).toMatchObject({ state, failureReason: reason });
        expect(current.ops).not.toContain("export-start:acme/widget");
      },
    );
  });
});
