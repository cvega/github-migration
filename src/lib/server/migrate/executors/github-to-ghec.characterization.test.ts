import { afterEach, describe, expect, test } from "bun:test";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import type { GitHubClients } from "$lib/server/core/github";
import { MigrationRetired } from "../runs/retirement";
import type { executeArchiveToGhec } from "./archive-to-ghec";
import {
  __setGitHubToGhecDependenciesForTests,
  resumeGitHubToGhecMigration,
  runGitHubToGhecMigration,
} from "./github-to-ghec";

// Characterization of the GitHub-to-GHEC executor: step and checkpoint order,
// the failure reason recorded at each stage, and the classification of every
// cancellation, retirement and uncertain remote write on start and resume.
// These pin current behavior before runGitHubToGhecMigration is split.

type ImportInput = Parameters<typeof executeArchiveToGhec>[0];
const PREFLIGHT_FAILED =
  "GitHub preflight failed; check the source version and source and target access";
const ARCHIVES_FAILED =
  "Could not prepare source archives; check the source export and archive configuration";
const IMPORT_PREPARE_FAILED = "Could not prepare the GHEC import; check source and target access";
const IMPORT_UNKNOWN = "GHEC import outcome is unknown; check the target before restarting";

const clients = {
  source: { name: "source" },
  sourceGraphql: { name: "source-graphql" },
  target: { name: "target" },
  targetGraphql: { name: "target-graphql" },
  getSourceToken: async () => "inert-source-token",
  getTargetToken: async () => "inert-target-token",
} as unknown as GitHubClients;

let restore = () => {};
afterEach(() => {
  restore();
  restore = () => {};
});

interface Harness {
  ops: string[];
  events: MigrationEvent[];
  clientRequests: unknown[];
}

function install(
  harness: Harness,
  overrides: Parameters<typeof __setGitHubToGhecDependenciesForTests>[0] = {},
) {
  restore = __setGitHubToGhecDependenciesForTests({
    requireTargetProfile: () => ({
      id: "ghec",
      platform: "ghec",
      displayName: "GHEC",
      apiUrl: "https://api.github.com",
      webUrl: "https://github.com",
      organizations: [],
    }),
    resolveSourceAuth: (token) => ({ token: token ?? "inert-env-source" }),
    resolveTargetAuth: (token) => ({ token: token ?? "inert-env-target" }),
    createClients: (request) => {
      harness.clientRequests.push(request);
      harness.ops.push("clients");
      return clients;
    },
    checkGhesVersion: async () => {
      harness.ops.push("version");
      return "3.16.2";
    },
    doesOrgExist: async () => {
      harness.ops.push("org");
      return true;
    },
    doesRepoExist: async () => {
      harness.ops.push("repo");
      return false;
    },
    getRepoCounts: async () => {
      harness.ops.push("counts");
      return { commits: 3, branches: 1, tags: 0, issues: 0, pullRequests: 0, releases: 0 };
    },
    getRepoSize: async () => {
      harness.ops.push("size");
      return 512;
    },
    updateMigrationSourceSize: (_id, size) => harness.ops.push(`persist-size:${size}`),
    updateCheckpoint: (_id, step, extras) =>
      harness.ops.push(`checkpoint:${step}${extras?.authMode ? `:${extras.authMode}` : ""}`),
    resolveArchives: async (_clients, migration, _options, emitStep, markExportPending) => {
      harness.ops.push("archives");
      emitStep("archive step");
      // Like the real resolver, only a GHES source creates source exports.
      if (migration.sourceApiUrl !== "https://api.github.com") {
        markExportPending?.(true);
        markExportPending?.(false);
      }
      return { gitArchiveUrl: "gei://git", metadataArchiveUrl: "gei://metadata" };
    },
    executeArchiveToGhec: async ({ migration }) => {
      harness.ops.push("import");
      migration.githubMigrationId = "RM_1";
      migration.state = "succeeded";
      return migration;
    },
    getRepositoryNodeId: async () => {
      harness.ops.push("node-id");
      return "R_1";
    },
    archiveRepository: async () => {
      harness.ops.push("archive-source");
      return true;
    },
    abortMigration: async (_graphql, id) => {
      harness.ops.push(`abort:${id}`);
      return true;
    },
    ...overrides,
  });
}

function harness(): Harness {
  return { ops: [], events: [], clientRequests: [] };
}

function run(
  current: Harness,
  options: Partial<Parameters<typeof runGitHubToGhecMigration>[0]> = {},
) {
  return runGitHubToGhecMigration({
    id: "github-run",
    sourceApiUrl: "https://ghes.example/api/v3",
    sourceRepo: "acme/widget",
    targetOrg: "cloud",
    emit: (event) => current.events.push(event),
    ...options,
  });
}

function stepMessages(current: Harness): string[] {
  return current.events.flatMap((event) =>
    event.eventType === "step" ? [event.payload.message] : [],
  );
}

describe("start", () => {
  test("a GHES source runs preflight, measurement, archives, import and source archival in order", async () => {
    const current = harness();
    let imported: ImportInput | undefined;
    install(current, {
      executeArchiveToGhec: async (input) => {
        imported = input;
        current.ops.push("import");
        input.migration.state = "succeeded";
        return input.migration;
      },
    });
    const result = await run(current, {
      archiveSource: true,
      sourceToken: "inert-request-source",
      targetToken: "inert-request-target",
      noSslVerify: true,
    });
    expect(result).toMatchObject({ state: "succeeded", sourceSizeKb: 512 });
    expect(result.sourceCounts).toMatchObject({ commits: 3 });
    expect(current.ops).toEqual([
      "clients",
      "checkpoint:preflight:request-pat",
      "version",
      "org",
      "repo",
      "counts",
      "size",
      "persist-size:512",
      "archives",
      "checkpoint:source_export",
      "checkpoint:archive_upload",
      "import",
      "checkpoint:post_migration",
      "node-id",
      "archive-source",
    ]);
    expect(current.clientRequests).toEqual([
      {
        sourceApiUrl: "https://ghes.example/api/v3",
        sourceAuth: { token: "inert-request-source" },
        targetApiUrl: "https://api.github.com",
        targetAuth: { token: "inert-request-target" },
        noSslVerify: true,
      },
    ]);
    expect(stepMessages(current)).toEqual([
      "Starting migration: acme/widget -> cloud/widget",
      "GHES version OK: 3.16.2",
      "Pre-flight checks passed",
      "archive step",
      "Source repository acme/widget archived",
    ]);
    expect(current.events.at(-1)).toMatchObject({
      payload: { postTerminal: { operation: "source_archive", outcome: "succeeded" } },
    });
    expect(imported).toMatchObject({
      sourceRepoUrl: "https://ghes.example/acme/widget",
      sourceToken: "inert-source-token",
      targetToken: "inert-target-token",
      gitArchiveUrl: "gei://git",
      metadataArchiveUrl: "gei://metadata",
    });
  });

  test("a GHEC source records archiving, skips the version check and keeps optional counts optional", async () => {
    const current = harness();
    install(current, {
      getRepoCounts: async () => {
        current.ops.push("counts");
        throw new Error("unavailable");
      },
      getRepoSize: async () => {
        current.ops.push("size");
        return null;
      },
      doesRepoExist: async () => {
        current.ops.push("repo");
        return true;
      },
    });
    const result = await run(current, { sourceApiUrl: "https://api.github.com" });
    expect(result).toMatchObject({ state: "succeeded", sourceCounts: null, sourceSizeKb: null });
    expect(current.ops).toEqual([
      "clients",
      "checkpoint:preflight:request-pat",
      "org",
      "repo",
      "counts",
      "size",
      "checkpoint:archiving",
      "archives",
      "import",
      "checkpoint:post_migration",
    ]);
    expect(stepMessages(current)[1]).toStartWith(
      "Target repo cloud/widget already exists - GitHub will reject the import",
    );
  });

  test("an unsuccessful import result is returned without post-migration work", async () => {
    const current = harness();
    install(current, {
      executeArchiveToGhec: async ({ migration }) => {
        current.ops.push("import");
        migration.state = "failed";
        migration.failureReason = "import rejected";
        return migration;
      },
    });
    const result = await run(current, { archiveSource: true });
    expect(result).toMatchObject({ state: "failed", failureReason: "import rejected" });
    expect(current.ops.at(-1)).toBe("import");
    expect(current.events.filter((event) => event.eventType === "failure")).toEqual([]);
  });

  test.each([
    {
      stage: "preflight",
      fail: { doesOrgExist: async () => false },
      reason: PREFLIGHT_FAILED,
    },
    {
      stage: "archives",
      fail: {
        resolveArchives: async () => {
          throw new Error("inert archive diagnostic");
        },
      },
      reason: ARCHIVES_FAILED,
    },
    {
      stage: "import preparation",
      fail: {
        executeArchiveToGhec: async () => {
          throw new Error("inert import diagnostic");
        },
      },
      reason: IMPORT_PREPARE_FAILED,
    },
  ])(
    "a definite failure during $stage is failed with its stage reason and one failure event",
    async ({ fail, reason }) => {
      const current = harness();
      install(current, fail);
      // A GitHub.com source has no source exports, so only the stage decides the reason.
      const result = await run(current, { sourceApiUrl: "https://api.github.com" });
      expect(result).toMatchObject({ state: "failed", failureReason: reason });
      expect(result.completedAt).not.toBeNull();
      expect(result.elapsedSeconds).toBeGreaterThanOrEqual(0);
      expect(current.events.filter((event) => event.eventType === "failure")).toEqual([
        expect.objectContaining({ phase: "FAILED", payload: { error: reason } }),
      ]);
    },
  );

  test("a GHES failure after both source exports were accepted requires their review", async () => {
    const current = harness();
    install(current, {
      executeArchiveToGhec: async () => {
        current.ops.push("import");
        throw new Error("inert import diagnostic");
      },
    });
    const result = await run(current);
    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Source exports were accepted; check the source exports before restarting",
    });
    expect(current.events.filter((event) => event.eventType === "failure")).toEqual([]);
  });

  test("a GHES failure while a source export is pending requires source review", async () => {
    const current = harness();
    install(current, {
      resolveArchives: async (_clients, _migration, _options, _emit, markExportPending) => {
        markExportPending?.(true);
        throw new Error("inert export diagnostic");
      },
    });
    expect(await run(current)).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Source export outcome is unknown; check the source before restarting",
    });
  });

  test("source archival that is not confirmed is reported without failing the migration", async () => {
    const current = harness();
    install(current, { archiveRepository: async () => false });
    const result = await run(current, { archiveSource: true });
    expect(result.state).toBe("succeeded");
    expect(current.events.at(-1)).toMatchObject({
      payload: {
        message: "Source archival could not be confirmed; check the source repository",
        postTerminal: { operation: "source_archive", outcome: "failed" },
      },
    });
  });

  test("a server retirement holds the run for reconciliation without cancelling", async () => {
    const current = harness();
    const controller = new AbortController();
    install(current, {
      executeArchiveToGhec: async ({ migration }) => {
        migration.githubMigrationId = "RM_1";
        controller.abort(new MigrationRetired());
        throw controller.signal.reason;
      },
    });
    const result = await run(current, { signal: controller.signal });
    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason:
        "Server stopped while the import was running; check the target before restarting",
    });
    expect(current.ops.filter((op) => op.startsWith("abort"))).toEqual([]);
  });

  test.each([
    {
      name: "before any target write",
      id: null,
      started: false,
      state: "cancelled",
      reason: "Migration cancelled",
      aborts: 0,
    },
    {
      name: "with an unknown start",
      id: null,
      started: true,
      state: "reconciliation_required",
      reason: "Remote migration start outcome is unknown",
      aborts: 0,
    },
    {
      name: "with a confirmed import ID",
      id: "RM_2",
      started: true,
      state: "cancelled",
      reason: "Migration cancelled",
      aborts: 1,
    },
  ])("an operator cancel $name", async ({ id, started, state, reason, aborts }) => {
    const current = harness();
    const controller = new AbortController();
    install(current, {
      executeArchiveToGhec: async ({ migration, markRemoteStartMayHaveSucceeded }) => {
        if (started) markRemoteStartMayHaveSucceeded?.(true);
        if (id) migration.githubMigrationId = id;
        controller.abort(new Error("Operator cancelled"));
        throw controller.signal.reason;
      },
    });
    const result = await run(current, {
      sourceApiUrl: "https://api.github.com",
      signal: controller.signal,
      targetToken: "inert-request-target",
    });
    expect(result).toMatchObject({ state, failureReason: reason });
    expect(current.ops.filter((op) => op.startsWith("abort"))).toHaveLength(aborts);
    if (aborts) {
      // The cancellation reuses the request-scoped credentials of the running attempt.
      expect(current.clientRequests.at(-1)).toMatchObject({
        targetAuth: { token: "inert-request-target" },
      });
    }
    expect(current.events.filter((event) => event.eventType === "failure")).toEqual([]);
  });

  test.each([
    { name: "an unconfirmed", abort: async () => false },
    {
      name: "an unavailable",
      abort: async () => {
        throw new Error("inert abort diagnostic");
      },
    },
  ])("$name cancellation of a confirmed import requires reconciliation", async ({ abort }) => {
    const current = harness();
    const controller = new AbortController();
    install(current, {
      abortMigration: abort,
      executeArchiveToGhec: async ({ migration }) => {
        migration.githubMigrationId = "RM_3";
        controller.abort(new Error("Operator cancelled"));
        throw controller.signal.reason;
      },
    });
    const result = await run(current, { signal: controller.signal });
    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Remote migration could not be confirmed cancelled",
      githubMigrationId: "RM_3",
    });
  });

  test("an import failure after a confirmed ID requires reconciliation", async () => {
    const current = harness();
    install(current, {
      executeArchiveToGhec: async ({ migration }) => {
        migration.githubMigrationId = "RM_4";
        throw new Error("inert monitor diagnostic");
      },
    });
    expect(await run(current)).toMatchObject({
      state: "reconciliation_required",
      failureReason: IMPORT_UNKNOWN,
    });
  });

  test("refuses a non-GitHub source or a non-GHEC target before any remote call", async () => {
    const current = harness();
    install(current);
    await expect(run(current, { sourceProvider: "gitlab" })).rejects.toThrow(
      "GitHub executor requires sourceProvider 'github'",
    );
    restore();
    install(current, {
      requireTargetProfile: () => ({
        id: "ghes",
        platform: "ghes",
        displayName: "GHES",
        apiUrl: "https://ghes-target.example/api/v3",
        webUrl: "https://ghes-target.example",
        organizations: [],
      }),
    });
    await expect(run(current)).rejects.toThrow("requires a GHEC target profile");
    expect(current.ops).toEqual([]);
  });
});

function recovered(requestOptions: Record<string, unknown> | null): Migration {
  return {
    id: "github-recovered",
    batchId: null,
    githubMigrationId: "RM_7",
    sourceProvider: "github",
    sourceApiUrl: "https://ghes.example/api/v3",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "cloud",
    targetRepo: "widget",
    state: "running",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date(Date.now() - 5_000).toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: requestOptions ? JSON.stringify(requestOptions) : null,
  };
}

describe("resume", () => {
  test("refuses to resume without a saved import ID", async () => {
    const current = harness();
    install(current);
    await expect(
      resumeGitHubToGhecMigration({ ...recovered(null), githubMigrationId: null }, () => {}),
    ).rejects.toThrow("missing githubMigrationId");
    expect(current.ops).toEqual([]);
  });

  test.each([
    { options: null, noSslVerify: undefined },
    { options: { noSslVerify: true, archiveSource: false }, noSslVerify: true },
  ])(
    "reconnects with server credentials and the saved TLS choice ($noSslVerify)",
    async ({ options, noSslVerify }) => {
      const current = harness();
      install(current, {
        monitorGhecMigration: async (_clients, migration, id) => {
          current.ops.push(`monitor:${id}`);
          return { ...migration, state: "succeeded" };
        },
      });
      const result = await resumeGitHubToGhecMigration(recovered(options), (event) =>
        current.events.push(event),
      );
      expect(result.state).toBe("succeeded");
      expect(current.ops).toEqual(["clients", "monitor:RM_7"]);
      expect(current.clientRequests).toEqual([
        {
          sourceApiUrl: "https://ghes.example/api/v3",
          noSslVerify,
          sourceAuth: { token: "inert-env-source" },
          targetApiUrl: "https://api.github.com",
          targetAuth: { token: "inert-env-target" },
        },
      ]);
      expect(stepMessages(current)).toEqual(["Reconnecting to in-flight migration RM_7"]);
    },
  );

  test("a recovered success that required source archival reports it as not attempted", async () => {
    const current = harness();
    install(current, {
      monitorGhecMigration: async (_clients, migration) => ({ ...migration, state: "succeeded" }),
    });
    await resumeGitHubToGhecMigration(recovered({ archiveSource: true }), (event) =>
      current.events.push(event),
    );
    expect(current.events.at(-1)).toMatchObject({
      payload: { postTerminal: { operation: "source_archive", outcome: "not_attempted" } },
    });
    expect(current.ops).not.toContain("archive-source");
  });

  test("a recovered failure is returned without the archival note", async () => {
    const current = harness();
    install(current, {
      monitorGhecMigration: async (_clients, migration) => ({ ...migration, state: "failed" }),
    });
    const result = await resumeGitHubToGhecMigration(recovered({ archiveSource: true }), (event) =>
      current.events.push(event),
    );
    expect(result.state).toBe("failed");
    expect(stepMessages(current)).toEqual(["Reconnecting to in-flight migration RM_7"]);
  });

  test("an operator cancel of a recovered import uses server credentials to abort it", async () => {
    const current = harness();
    const controller = new AbortController();
    install(current, {
      monitorGhecMigration: async () => {
        controller.abort(new Error("Operator cancelled"));
        throw controller.signal.reason;
      },
    });
    const result = await resumeGitHubToGhecMigration(
      recovered({ noSslVerify: true }),
      () => {},
      controller.signal,
    );
    expect(result).toMatchObject({ state: "cancelled", failureReason: "Migration cancelled" });
    expect(current.ops).toEqual(["clients", "clients", "abort:RM_7"]);
    expect(current.clientRequests.at(-1)).toEqual({
      sourceApiUrl: "https://ghes.example/api/v3",
      sourceAuth: { token: "inert-env-source" },
      targetApiUrl: "https://api.github.com",
      targetAuth: { token: "inert-env-target" },
      noSslVerify: undefined,
    });
    expect(result.elapsedSeconds).toBeGreaterThanOrEqual(5);
  });
});
