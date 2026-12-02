/**
 * Offline contract coverage for the GitHub.com direct-cloud route to GHEC
 * (`github` source, `github-api` executor, no archive transport).
 *
 * Every provider response in this file is SYNTHETIC: hand-written to the shape
 * of the documented GitHub GraphQL schema, not a recording. The repository has
 * no sanitized recorded GitHub.com or GHEC exchange, and none is fabricated
 * here. Replacing these doubles with recordings, and a live disposable-target
 * contract, remain open gaps (see docs/route-matrix.md#github-evidence).
 *
 * The provider boundary is substituted at the GraphQL transport, the REST
 * existence/count lookups and the poll delay. Executor, importer submission,
 * monitor, checkpoint persistence, recovery classification and settlement run
 * for real against an in-memory SQLite store.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { Counts, Migration, MigrationEvent } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import type { GitHubClients } from "$lib/server/core/github";
import { getEvents, insertEvent } from "../database/events";
import { getMigration, insertMigration, updateCheckpoint } from "../database/migrations";
import { migrateStore } from "../database/schema";
import { __setArchiveTransportDependenciesForTests } from "../github/exports";
import { __setMonitorDependenciesForTests } from "../github/monitor";
import { activeMigrationRuns } from "../runs/active";
import { createMigrationRunFinisher } from "../runs/finish";
import { recoverMigrationRuns } from "../runs/recovery";
import { serializeRequestOptions } from "../validate";
import { __setArchiveToGhecDependenciesForTests } from "./archive-to-ghec";
import {
  __setGitHubToGhecDependenciesForTests,
  resumeGitHubToGhecMigration,
  runGitHubToGhecMigration,
} from "./github-to-ghec";
import { getExecutorForMigration } from "./registry";

const SOURCE_TOKEN = "synthetic-source-token";
const TARGET_TOKEN = "synthetic-target-token";
const REMOTE_ID = "RM_synthetic";

const sourceCounts: Counts = {
  commits: 12,
  branches: 3,
  tags: 2,
  issues: 5,
  pullRequests: 4,
  releases: 1,
};
const targetCounts: Counts = { ...sourceCounts };

interface Operation {
  name: string;
  variables: Record<string, unknown>;
}

/** Synthetic GHEC GraphQL endpoint. `states` is the sequence of migration states reported. */
function syntheticTargetGraphql(
  states: readonly string[],
  options: { unobservable?: boolean } = {},
) {
  const operations: Operation[] = [];
  let statusReads = 0;
  const graphql = async (query: string, variables: Record<string, unknown> = {}) => {
    const name = query.includes("createMigrationSource(")
      ? "createMigrationSource"
      : query.includes("startRepositoryMigration(")
        ? "startRepositoryMigration"
        : query.includes("node(id")
          ? "migrationStatus"
          : query.includes("organization(login") && !query.includes("databaseId")
            ? "organizationId"
            : "unexpected";
    operations.push({ name, variables });
    switch (name) {
      case "organizationId":
        return { organization: { id: "O_synthetic" } };
      case "createMigrationSource":
        return { createMigrationSource: { migrationSource: { id: "MS_synthetic" } } };
      case "startRepositoryMigration":
        return { startRepositoryMigration: { repositoryMigration: { id: REMOTE_ID } } };
      case "migrationStatus": {
        statusReads += 1;
        if (options.unobservable) throw new Error("synthetic status outage");
        const state = states[Math.min(statusReads, states.length) - 1] ?? "UNKNOWN";
        return {
          node: {
            state,
            repositoryName: "widget",
            warningsCount: 0,
            failureReason: state.startsWith("FAILED") ? "synthetic failure" : "",
            migrationLogUrl: "",
          },
        };
      }
      default:
        throw new Error("synthetic endpoint received an unexpected operation");
    }
  };
  return {
    graphql,
    operations,
    names: () => operations.map((operation) => operation.name),
    statusReads: () => statusReads,
  };
}

let restorers: Array<() => void> = [];
beforeEach(() => {
  // The monitor and importer log retries and unavailable counts by design.
  for (const method of ["warn", "log"] as const) {
    const spy = spyOn(console, method).mockImplementation(() => {});
    restorers.push(() => spy.mockRestore());
  }
  initStore(":memory:", [migrateStore]);
});
afterEach(() => {
  for (const restore of restorers.reverse()) restore();
  restorers = [];
  closeStore();
});

interface Harness {
  endpoint: ReturnType<typeof syntheticTargetGraphql>;
  checkpoints: string[];
  archiveTransport: ReturnType<typeof mock>;
  ghesVersionChecks: ReturnType<typeof mock>;
  sourceArchival: ReturnType<typeof mock>;
  sourceAuthCalls: unknown[][];
}

function installSyntheticCloud(options: {
  states: readonly string[];
  unobservable?: boolean;
  /** Counts the monitor reads from the target; `null` makes that lookup fail. */
  terminalCounts?: Counts | null;
  /** Counts the post-monitor fallback lookup returns; `null` makes it fail. */
  fallbackCounts?: Counts | null;
}): Harness {
  const endpoint = syntheticTargetGraphql(options.states, options);
  const checkpoints: string[] = [];
  const archiveTransport = mock(async () => {
    throw new Error("archive transport must not be used for a cloud source");
  });
  const ghesVersionChecks = mock(async () => "3.15.0");
  const sourceArchival = mock(async () => true);
  const sourceAuthCalls: unknown[][] = [];
  const clients = {
    source: {},
    sourceGraphql: async () => {
      throw new Error("source GraphQL is not part of this contract");
    },
    target: {},
    targetGraphql: endpoint.graphql,
    getSourceToken: async () => SOURCE_TOKEN,
    getTargetToken: async () => TARGET_TOKEN,
  } as unknown as GitHubClients;
  const record: typeof updateCheckpoint = (id, step, extras) => {
    checkpoints.push(step);
    updateCheckpoint(id, step, extras);
  };

  restorers.push(
    __setGitHubToGhecDependenciesForTests({
      requireTargetProfile: () => ({
        id: "ghec",
        platform: "ghec",
        displayName: "GHEC",
        apiUrl: "https://api.github.com",
        webUrl: "https://github.com",
        organizations: [],
      }),
      createClients: () => clients,
      resolveSourceAuth: (...args: unknown[]) => {
        sourceAuthCalls.push(args);
        return { token: SOURCE_TOKEN };
      },
      resolveTargetAuth: () => ({ token: TARGET_TOKEN }),
      checkGhesVersion: ghesVersionChecks,
      doesOrgExist: async () => true,
      doesRepoExist: async () => false,
      getRepoCounts: async () => sourceCounts,
      getRepoSize: async () => 42,
      archiveRepository: sourceArchival,
      getRepositoryNodeId: async () => "R_synthetic",
      updateCheckpoint: record,
    }),
    __setArchiveToGhecDependenciesForTests({
      updateCheckpoint: record,
      getRepoCounts: async () => {
        if (options.fallbackCounts) return options.fallbackCounts;
        throw new Error("synthetic count outage");
      },
    }),
    __setMonitorDependenciesForTests({
      doesRepoExist: async () => endpoint.statusReads() > 1,
      getRepoCounts: async () => {
        if (options.terminalCounts === null) throw new Error("synthetic count outage");
        return options.terminalCounts ?? targetCounts;
      },
      fetch: async () => {
        throw new Error("no failure log is fetched in this contract");
      },
      wait: async () => {},
    }),
    __setArchiveTransportDependenciesForTests({
      startGitArchiveExport: archiveTransport,
      startMetadataArchiveExport: archiveTransport,
      waitForArchive: archiveTransport,
    }),
  );
  return {
    endpoint,
    checkpoints,
    archiveTransport,
    ghesVersionChecks,
    sourceArchival,
    sourceAuthCalls,
  };
}

function cloudMigration(id: string, overrides: Partial<Migration> = {}): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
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
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: serializeRequestOptions({
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      sourceRepo: "acme/widget",
      targetProfileId: "ghec",
      targetOrg: "cloud",
      targetRepo: "widget",
      skipReleases: true,
      archiveSource: true,
      targetRepoVisibility: "private",
    }),
    ...overrides,
  };
}

function storedCheckpoint(id: string) {
  return getDb()
    .query("SELECT pipeline_step, github_migration_id FROM migrations WHERE id = ?")
    .get(id) as { pipeline_step: string | null; github_migration_id: string | null };
}

function settle(result: Migration): void {
  const claim = activeMigrationRuns.claim(result.id);
  if (!claim) throw new Error("synthetic run could not be claimed");
  createMigrationRunFinisher(() => {}).settleResult(result.id, claim.token, result);
}

describe("GitHub.com direct cloud route (synthetic provider responses)", () => {
  test("submits one cloud import with no archives and persists the migrated-data evidence", async () => {
    const harness = installSyntheticCloud({ states: ["IN_PROGRESS", "SUCCEEDED"] });
    insertMigration(cloudMigration("cloud-run"));
    const events: MigrationEvent[] = [];

    const result = await runGitHubToGhecMigration({
      id: "cloud-run",
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      sourceRepo: "acme/widget",
      targetProfileId: "ghec",
      targetOrg: "cloud",
      targetRepo: "widget",
      skipReleases: true,
      targetRepoVisibility: "private",
      emit: (event) => {
        insertEvent(event);
        events.push(event);
      },
    });

    // The cloud route never touches GHES version checks or archive export.
    expect(harness.ghesVersionChecks).not.toHaveBeenCalled();
    expect(harness.archiveTransport).not.toHaveBeenCalled();
    expect(
      events.map((event) => (event.eventType === "step" ? event.payload.message : "")),
    ).toContain("GHEC to GHEC migration - no archive export needed");

    // Exactly one source registration and one import submission, then status reads only.
    expect(harness.endpoint.names()).toEqual([
      "organizationId",
      "createMigrationSource",
      "startRepositoryMigration",
      "migrationStatus",
      "migrationStatus",
    ]);
    const submission = harness.endpoint.operations.find(
      (operation) => operation.name === "startRepositoryMigration",
    );
    expect(submission?.variables).toMatchObject({
      sourceId: "MS_synthetic",
      ownerId: "O_synthetic",
      sourceRepositoryUrl: "https://github.com/acme/widget",
      repositoryName: "widget",
      gitArchiveUrl: null,
      metadataArchiveUrl: null,
      skipReleases: true,
      targetRepoVisibility: "private",
      lockSource: false,
      continueOnError: true,
      // A lost response must never replay the mutation inside the SDK.
      request: { retries: 0 },
    });
    expect(
      harness.endpoint.operations.find((operation) => operation.name === "createMigrationSource")
        ?.variables,
    ).toMatchObject({ request: { retries: 0 }, type: "GITHUB_ARCHIVE" });

    // The remote ID is durable before monitoring, and checkpoints advance in order.
    expect(harness.checkpoints).toEqual([
      "preflight",
      "archiving",
      "ghec_starting",
      "monitoring",
      "post_migration",
    ]);
    expect(storedCheckpoint("cloud-run")).toEqual({
      pipeline_step: "post_migration",
      github_migration_id: REMOTE_ID,
    });

    expect(result).toMatchObject({
      state: "succeeded",
      githubMigrationId: REMOTE_ID,
      sourceCounts,
      targetCounts,
      sourceSizeKb: 42,
    });
    // Source archival was requested by neither the run nor this request.
    expect(harness.sourceArchival).not.toHaveBeenCalled();

    settle(result);
    expect(getMigration("cloud-run")).toMatchObject({
      state: "succeeded",
      githubMigrationId: REMOTE_ID,
      sourceCounts,
      targetCounts,
    });
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["snapshot", "phase_change", "complete"]),
    );
    // Credentials reach the importer mutation only; nothing durable carries them.
    const durable = JSON.stringify([getMigration("cloud-run"), getEvents("cloud-run"), events]);
    expect(durable).not.toContain(SOURCE_TOKEN);
    expect(durable).not.toContain(TARGET_TOKEN);
  });

  test("a rejected cloud import settles as failed and records no migrated data", async () => {
    installSyntheticCloud({ states: ["FAILED"] });
    insertMigration(cloudMigration("cloud-failed"));

    const result = await runGitHubToGhecMigration({
      id: "cloud-failed",
      sourceRepo: "acme/widget",
      targetOrg: "cloud",
      emit: insertEvent,
    });
    settle(result);

    expect(getMigration("cloud-failed")).toMatchObject({
      state: "failed",
      githubMigrationId: REMOTE_ID,
      failureReason: "Migration failed on GHEC",
      targetCounts: null,
    });
    expect(getEvents("cloud-failed").at(-1)).toMatchObject({ eventType: "failure" });
  });

  test("a GHES-targeted or foreign-provider request is refused before any remote call", async () => {
    const harness = installSyntheticCloud({ states: ["SUCCEEDED"] });
    restorers.push(
      __setGitHubToGhecDependenciesForTests({
        requireTargetProfile: () => ({
          id: "ghes",
          platform: "ghes",
          displayName: "GHES",
          apiUrl: "https://ghes.example/api/v3",
          webUrl: "https://ghes.example",
          organizations: [],
        }),
        createClients: () => {
          throw new Error("no client may be built for a refused route");
        },
      }),
    );
    await expect(
      runGitHubToGhecMigration({
        sourceRepo: "acme/widget",
        targetOrg: "cloud",
        targetProfileId: "ghes",
        emit: () => {},
      }),
    ).rejects.toThrow("GitHub-to-GHEC executor requires a GHEC target profile");
    await expect(
      runGitHubToGhecMigration({
        sourceProvider: "gitlab",
        sourceRepo: "acme/widget",
        targetOrg: "cloud",
        emit: () => {},
      }),
    ).rejects.toThrow("GitHub executor requires sourceProvider 'github'");
    expect(harness.endpoint.operations).toEqual([]);
  });

  test("characterization: a GHE.com source takes the cloud path with its own tenant URL (unverified route)", async () => {
    // docs/route-matrix.md records GHE.com as a source for the GitHub.com target as
    // unverified. This pins today's classification so a change is deliberate.
    const harness = installSyntheticCloud({ states: ["SUCCEEDED"] });
    insertMigration(cloudMigration("tenant-run", { sourceApiUrl: "https://api.sample.ghe.com" }));

    const result = await runGitHubToGhecMigration({
      id: "tenant-run",
      sourceApiUrl: "https://api.sample.ghe.com",
      sourceRepo: "acme/widget",
      targetOrg: "cloud",
      emit: () => {},
    });

    expect(result.state).toBe("succeeded");
    expect(harness.ghesVersionChecks).not.toHaveBeenCalled();
    expect(harness.archiveTransport).not.toHaveBeenCalled();
    const submission = harness.endpoint.operations.find(
      (operation) => operation.name === "startRepositoryMigration",
    );
    expect(submission?.variables).toMatchObject({
      sourceRepositoryUrl: "https://sample.ghe.com/acme/widget",
      gitArchiveUrl: null,
    });
    // The importer source is always the GitHub.com archive source type.
    expect(
      harness.endpoint.operations.find((operation) => operation.name === "createMigrationSource")
        ?.variables,
    ).toMatchObject({ sourceUrl: "https://github.com" });
  });
});

describe("GitHub.com direct cloud recovery (synthetic provider responses)", () => {
  test("recovers an acknowledged import by monitoring it, never resubmitting", async () => {
    const harness = installSyntheticCloud({ states: ["IN_PROGRESS", "SUCCEEDED"] });
    const row = cloudMigration("cloud-ack");
    insertMigration(row);
    updateCheckpoint("cloud-ack", "monitoring", { githubMigrationId: REMOTE_ID });
    const launched: Migration[] = [];

    recoverMigrationRuns({
      validateScope: () => null,
      launchRecoveredPipeline: (migration) => {
        launched.push(migration);
        return true;
      },
      drainQueue: () => {},
    });

    expect(launched.map((migration) => migration.id)).toEqual(["cloud-ack"]);
    const [recovered] = launched;
    expect(recovered?.githubMigrationId).toBe(REMOTE_ID);
    // Approved nonsecret options and admitted identity survive recovery unchanged.
    expect(recovered?.requestOptions).toBe(row.requestOptions);
    expect(recovered).toMatchObject({
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      targetPlatform: "ghec",
      targetProfileId: "ghec",
    });
    expect(harness.endpoint.operations).toEqual([]);

    const events: MigrationEvent[] = [];
    const result = await getExecutorForMigration(recovered as Migration).resume(
      recovered as Migration,
      (event) => {
        insertEvent(event);
        events.push(event);
      },
    );

    expect(harness.endpoint.names()).toEqual(["migrationStatus", "migrationStatus"]);
    expect(harness.endpoint.operations[0]?.variables).toMatchObject({ id: REMOTE_ID });
    expect(harness.archiveTransport).not.toHaveBeenCalled();
    expect(harness.ghesVersionChecks).not.toHaveBeenCalled();
    // Recovery uses server credentials only, never request-scoped ones.
    expect(harness.sourceAuthCalls).toEqual([[undefined, undefined, recovered?.sourceApiUrl]]);
    // Source archival was approved but is not retried after recovery.
    expect(harness.sourceArchival).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      eventType: "step",
      payload: { postTerminal: { operation: "source_archive", outcome: "not_attempted" } },
    });
    expect(result).toMatchObject({
      state: "succeeded",
      githubMigrationId: REMOTE_ID,
      targetCounts,
    });

    settle(result);
    expect(getMigration("cloud-ack")).toMatchObject({
      state: "succeeded",
      githubMigrationId: REMOTE_ID,
      targetCounts,
    });
    expect(storedCheckpoint("cloud-ack").github_migration_id).toBe(REMOTE_ID);
  });

  test("a recovered import that FAILED on the target keeps its ID and records no counts", async () => {
    installSyntheticCloud({ states: ["FAILED_VALIDATION"] });
    insertMigration(cloudMigration("cloud-ack-failed"));
    updateCheckpoint("cloud-ack-failed", "monitoring", { githubMigrationId: REMOTE_ID });

    const result = await resumeGitHubToGhecMigration(
      getMigration("cloud-ack-failed") as Migration,
      insertEvent,
    );
    settle(result);

    expect(getMigration("cloud-ack-failed")).toMatchObject({
      state: "failed",
      githubMigrationId: REMOTE_ID,
      targetCounts: null,
    });
  });

  test("an unobservable recovered import requires reconciliation and is never reported succeeded", async () => {
    const harness = installSyntheticCloud({ states: [], unobservable: true });
    insertMigration(cloudMigration("cloud-lost"));
    updateCheckpoint("cloud-lost", "monitoring", { githubMigrationId: REMOTE_ID });

    const result = await resumeGitHubToGhecMigration(
      getMigration("cloud-lost") as Migration,
      insertEvent,
    );

    // The monitor gives up after its bounded retries; the submission is not repeated.
    expect(harness.endpoint.names().every((name) => name === "migrationStatus")).toBe(true);
    expect(harness.endpoint.statusReads()).toBe(10);
    expect(result).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: REMOTE_ID,
      failureReason: "GHEC import outcome is unknown; check the target before restarting",
      targetCounts: null,
    });
    settle(result);
    expect(getMigration("cloud-lost")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: REMOTE_ID,
      targetCounts: null,
    });
  });

  test("target counts unavailable after success stay unknown instead of becoming zero", async () => {
    installSyntheticCloud({
      states: ["SUCCEEDED"],
      terminalCounts: null,
      fallbackCounts: null,
    });
    insertMigration(cloudMigration("cloud-uncounted"));
    updateCheckpoint("cloud-uncounted", "monitoring", { githubMigrationId: REMOTE_ID });

    const result = await resumeGitHubToGhecMigration(
      getMigration("cloud-uncounted") as Migration,
      insertEvent,
    );
    settle(result);

    expect(result.state).toBe("succeeded");
    expect(getMigration("cloud-uncounted")).toMatchObject({
      state: "succeeded",
      targetCounts: null,
    });
  });

  test("a failed terminal count lookup falls back to one fresh target observation", async () => {
    const fallback: Counts = { ...targetCounts, commits: 11 };
    installSyntheticCloud({
      states: ["SUCCEEDED"],
      terminalCounts: null,
      fallbackCounts: fallback,
    });
    insertMigration(cloudMigration("cloud-fallback"));
    updateCheckpoint("cloud-fallback", "monitoring", { githubMigrationId: REMOTE_ID });

    const result = await resumeGitHubToGhecMigration(
      getMigration("cloud-fallback") as Migration,
      insertEvent,
    );
    settle(result);

    expect(getMigration("cloud-fallback")?.targetCounts).toEqual(fallback);
  });

  test.each([
    ["preflight", "failed", "Server restarted during migration"],
    ["archiving", "failed", "Server restarted during migration"],
    [
      "ghec_starting",
      "reconciliation_required",
      "Server restarted with an unresolved remote migration outcome",
    ],
  ] as const)(
    "a cloud run interrupted at %s without an import ID becomes %s and is not relaunched",
    (step, state, reason) => {
      const harness = installSyntheticCloud({ states: ["SUCCEEDED"] });
      insertMigration(cloudMigration(`cloud-${step}`));
      updateCheckpoint(`cloud-${step}`, step);

      recoverMigrationRuns({
        validateScope: () => null,
        launchRecoveredPipeline: () => {
          throw new Error("A second submission was scheduled");
        },
        drainQueue: () => {},
      });

      expect(getMigration(`cloud-${step}`)).toMatchObject({ state, failureReason: reason });
      expect(storedCheckpoint(`cloud-${step}`).github_migration_id).toBeNull();
      expect(harness.endpoint.operations).toEqual([]);
    },
  );

  test("direct resume without a saved import ID cannot submit", async () => {
    const harness = installSyntheticCloud({ states: ["SUCCEEDED"] });
    insertMigration(cloudMigration("cloud-no-id"));
    await expect(
      resumeGitHubToGhecMigration(getMigration("cloud-no-id") as Migration, () => {}),
    ).rejects.toThrow("missing githubMigrationId");
    expect(harness.endpoint.operations).toEqual([]);
  });

  test("recovery stops an acknowledged import whose server credential scope is no longer valid", () => {
    const harness = installSyntheticCloud({ states: ["SUCCEEDED"] });
    insertMigration(cloudMigration("cloud-scope"));
    updateCheckpoint("cloud-scope", "monitoring", { githubMigrationId: REMOTE_ID });

    recoverMigrationRuns({
      validateScope: () => "Server credentials no longer cover this source",
      launchRecoveredPipeline: () => {
        throw new Error("Recovery launched without authorization");
      },
      drainQueue: () => {},
    });

    expect(getMigration("cloud-scope")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: REMOTE_ID,
      failureReason: "Server credentials no longer cover this source",
    });
    expect(harness.endpoint.operations).toEqual([]);
  });
});
