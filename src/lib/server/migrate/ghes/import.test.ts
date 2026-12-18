import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Counts, Migration, MigrationEvent } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { mappingKey } from "$lib/source/mapping-key";
import { requestSchema } from "../../../../../scripts/ghes-runner/contract";
import { getEvents, insertEvent } from "../database/events";
import { listIdentityMappings } from "../database/identity-mappings";
import { saveApprovedMapping } from "../database/identity-mappings.fixture";
import { getGhesImportJobByMigrationId, insertGhesImportJob } from "../database/import-jobs";
import {
  getMigration,
  hasUnexpectedDispatchCheckpoint,
  isGhesSlotHeld,
  requiresManualImportReview,
  updateMigrationState,
} from "../database/migrations";
import { insertSavedMigration as insertMigration } from "../database/saved-destination.fixture";
import { migrateStore } from "../database/schema";
import { ExporterOwnershipError, type ExporterWorker, exporterFailures } from "../exporters/worker";
import { confirmRestart } from "../manager";
import { activeMigrationRuns } from "../runs/active";
import { createMigrationRunFinisher } from "../runs/finish";
import { drainMigrationQueue, shouldQueueMigration } from "../runs/queue";
import { MigrationRetired } from "../runs/retirement";
import { reconcileRunnerReceipt, watchRunnerReceipts } from "../runs/runner-recovery";
import { importedRepository, ownedArchive, privateArchive } from "./archive.fixture";
import {
  defaultGhesWait,
  type ExporterGhesSourceAdapter,
  resumeExporterGhesMigration,
  runExporterGhesMigration,
} from "./import";

import { GhesMigratorBusyError, GhesSshClient } from "./ssh";

const targetCounts: Counts = {
  commits: 1,
  branches: 3,
  tags: 0,
  issues: 0,
  pullRequests: 2,
  releases: 0,
};

function migration(id: string): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
    targetProfileId: "ghes",
    targetPlatform: "ghes",
    targetApiUrl: "https://ghes.example/api/v3",
    sourceOrg: "group",
    sourceRepo: "project",
    targetOrg: "target",
    targetRepo: "project",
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

function adapter(worker: ExporterWorker): ExporterGhesSourceAdapter {
  return {
    provider: "gitlab",
    displayName: "GitLab",
    getConfig: () =>
      ({
        profile: {
          apiUrl: "https://ghes.example/api/v3",
          webUrl: "https://ghes.example",
        },
      }) as never,
    assertSource: () => {},
    createWorker: () => worker,
    verifyTargetUser: async () => {},
    readImportedRepository: async (_config, owner, name) => ({ owner, name, type: "Organization" }),
    fetchTargetCounts: async () => targetCounts,
    createSshClient: () => ({
      connect: async () => {},
      disconnect: () => {},
      remoteArchivePath: () => "/remote/archive.tar.gz",
      availableUploadBytes: async () => 1e9,
      uploadArchive: async () => "/remote/archive.tar.gz",
      prepare: async () => "migration-guid-123",
      conflicts: async () => ({ stdout: "", stderr: "" }),
      mappingRecords: async () => ({
        stdout:
          "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,,exported\n",
        stderr: "",
      }),
      map: async () => ({ stdout: "", stderr: "" }),
      import: async () => ({ stdout: "", stderr: "" }),
      repositoryAudit: async () => importedRepository,
      auditFailures: async () => ({ stdout: "", stderr: "" }),
      unlock: async () => ({ stdout: "", stderr: "" }),
      removeArchive: async () => ({ stdout: "", stderr: "" }),
    }),
    sourceWasLocked: async () => true,
    wait: async () => {},
  };
}

// Queued GHES fixtures dispatch only against a configured destination.
const priorGhesTarget = process.env.GHES_TARGET_URL;
let scratch: string;
let archivePath: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "ghes-import-"));
  archivePath = join(scratch, "archive.tar.gz");
  writeFileSync(archivePath, privateArchive);
  process.env.GHES_TARGET_URL = "https://ghes.example";
  initStore(":memory:", [migrateStore]);
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
  closeStore();
  if (priorGhesTarget === undefined) delete process.env.GHES_TARGET_URL;
  else process.env.GHES_TARGET_URL = priorGhesTarget;
});

describe("GHES import execution", () => {
  test.each(["abort", "deadline"])(
    "preserves the appliance hold after a silent prepare channel hits %s",
    async (mode) => {
      const record = { ...migration("silent"), sourceProvider: "bitbucket-server" as const };
      insertMigration(record);
      const controller = new AbortController();
      const connection = new EventEmitter();
      let destroyed = false;
      Object.assign(connection, {
        connect(options: { keepaliveInterval: number; keepaliveCountMax: number }) {
          expect(options.keepaliveInterval).toBeGreaterThan(0);
          expect(options.keepaliveCountMax).toBeGreaterThan(0);
          queueMicrotask(() => connection.emit("ready"));
        },
        exec(_command: string, callback: (error: null, channel: EventEmitter) => void) {
          callback(
            null,
            Object.assign(new EventEmitter(), {
              stderr: new EventEmitter(),
              end() {
                if (mode === "abort") {
                  updateMigrationState(record.id, "cancelling");
                  controller.abort();
                }
              },
            }),
          );
        },
        destroy() {
          destroyed = true;
        },
        end() {},
      });
      const source = adapter({
        submit: async () => ({ jobId: "export" }),
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      });
      source.provider = record.sourceProvider;
      const ssh = source.createSshClient({} as never);
      const client = new GhesSshClient(
        {} as never,
        connection as never,
        mode === "abort" ? 1000 : 10,
      );
      source.createSshClient = () => ({
        ...ssh,
        connect: client.connect.bind(client),
        prepare: client.prepare.bind(client),
        disconnect: client.disconnect.bind(client),
      });
      const registration = activeMigrationRuns.claim(record.id)!;
      const result = await runExporterGhesMigration(
        {
          id: record.id,
          sourceProvider: record.sourceProvider,
          signal: controller.signal,
          emit: insertEvent,
        },
        source,
      );
      createMigrationRunFinisher(() => {}).settleResult(record.id, registration.token, result);
      expect(destroyed).toBe(true);
      expect(getMigration(record.id)?.state).toBe("reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        phase: "preparing",
        ghesImportId: null,
      });
      expect(isGhesSlotHeld()).toBe(true);
      confirmRestart(record.id, "target/project");
      expect(isGhesSlotHeld()).toBe(false);
    },
  );

  test.each(["running", "expired", "unstarted"] as const)(
    "releases the GHES slot after a %s exporter fails",
    async (scenario) => {
      const record = migration("exporter");
      insertMigration(record);
      insertMigration({ ...record, id: "next", state: "queued" });
      const calls: string[] = [];
      const source = adapter({
        submit: async () => {
          calls.push("submit");
          return { jobId: "export-job" };
        },
        inspect: async (jobId) => {
          calls.push(`inspect ${jobId}`);
          return scenario === "unstarted"
            ? { jobId, state: "failed", failureReason: exporterFailures.unstarted }
            : { jobId, state: "running" };
        },
        cancel: async (id) => {
          calls.push(`stop ${id}`);
        },
        cleanup: async (id) => {
          calls.push(`remove ${id}`);
        },
      });
      source.wait = defaultGhesWait;
      if (scenario !== "running") {
        insertGhesImportJob({
          id: "job",
          migrationId: record.id,
          phase: "exporting",
          exporterJobId: "export-job",
          archivePath: null,
          archiveSha256: null,
          ghesImportId: null,
          sourceWasArchived: true,
          failureReason: null,
          updatedAt: record.startedAt,
          createdAt: scenario === "expired" ? new Date(0).toISOString() : record.startedAt,
        });
      }
      const previous = process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
      process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = scenario === "running" ? "100" : "60000";
      const registration = activeMigrationRuns.claim(record.id)!;
      activeMigrationRuns.enqueue("next", { sourceRepo: "group/next", targetOrg: "target" });
      const launched: string[] = [];
      const drain = () =>
        drainMigrationQueue((id) => {
          launched.push(id);
          return true;
        });
      try {
        drain();
        expect(launched).toEqual([]);
        const result =
          scenario === "running"
            ? await runExporterGhesMigration(
                { id: record.id, sourceProvider: record.sourceProvider, emit: insertEvent },
                source,
              )
            : await resumeExporterGhesMigration(record, insertEvent, undefined, source);
        createMigrationRunFinisher(drain).settleResult(record.id, registration.token, result);
        const failureReason =
          scenario === "unstarted"
            ? "GitLab export failed: Exporter container was never started"
            : "GHES exporter timed out";
        expect(getMigration(record.id)).toMatchObject({ state: "failed", failureReason });
        expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
          phase: "failed",
          failureReason,
        });
        expect(calls).toEqual(
          scenario === "unstarted"
            ? ["inspect export-job", "remove export-job"]
            : [
                ...(scenario === "running" ? ["submit"] : []),
                "inspect export-job",
                "stop export-job",
                "remove export-job",
              ],
        );
        expect(launched).toEqual(["next"]);
      } finally {
        activeMigrationRuns.finish(record.id, registration.token);
        activeMigrationRuns.dropQueued("next");
        if (previous === undefined) delete process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
        else process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = previous;
      }
    },
  );

  test.each(["completed", "unavailable", "reassigned", "cleanup pending"] as const)(
    "inspects an expired recovery and preserves ownership when %s",
    async (scenario) => {
      const record = {
        ...migration("expired-recovery"),
        sourceProvider: "bitbucket-server" as const,
      };
      insertMigration(record);
      insertGhesImportJob({
        id: "original",
        migrationId: record.id,
        phase: "exporting",
        exporterJobId: "old-export",
        archivePath: null,
        archiveSha256: null,
        ghesImportId: null,
        sourceWasArchived: true,
        failureReason: null,
        createdAt: scenario === "reassigned" ? record.startedAt : new Date(0).toISOString(),
        updatedAt: record.startedAt,
      });
      const calls: string[] = [];
      let refuseCleanup = scenario === "cleanup pending";
      const source = adapter({
        submit: async () => {
          calls.push("submit");
          return { jobId: "new-export" };
        },
        inspect: async (id, migrationId, signal) => {
          calls.push(`inspect ${id}`);
          expect(signal?.aborted).toBe(false);
          expect(migrationId).toBe(record.id);
          if (scenario === "reassigned") throw new ExporterOwnershipError();
          if (scenario === "unavailable") throw new Error("inert-private-detail");
          return refuseCleanup
            ? { jobId: id, state: "running" }
            : {
                jobId: id,
                state: "succeeded",
                archive: { path: archivePath, sha256: "a".repeat(64) },
              };
        },
        cancel: async (id) => {
          calls.push(`stop ${id}`);
          throw new Error("inert-private-detail");
        },
        cleanup: async (id) => {
          calls.push(`remove ${id}`);
          if (refuseCleanup) throw new Error("inert-private-detail");
        },
      });
      source.provider = record.sourceProvider;
      source.localMappingRecords = async () =>
        "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,,exported\n";
      source.wait = async () => {
        throw new Error("Expired recovery must not poll again");
      };
      const result = await resumeExporterGhesMigration(record, insertEvent, undefined, source);
      if (scenario === "unavailable" || scenario === "reassigned") {
        expect(result.state).toBe("reconciliation_required");
        expect(result.failureReason).toContain(
          scenario === "reassigned"
            ? "ownership could not be confirmed"
            : "exporter status is unconfirmed",
        );
        expect(result.failureReason).not.toContain("inert-private-detail");
        expect(calls).toEqual(["inspect old-export"]);
        expect(getGhesImportJobByMigrationId(record.id)?.exporterJobId).toBe("old-export");
        return;
      }
      if (scenario === "completed") {
        expect(result.state).toBe("succeeded");
        expect(calls).toEqual(["inspect old-export", "remove old-export"]);
        expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
          id: "original",
          archiveSha256: "a".repeat(64),
          phase: "succeeded",
        });
        return;
      }
      const run = () =>
        runExporterGhesMigration(
          { id: record.id, sourceProvider: record.sourceProvider, emit: insertEvent },
          source,
        );
      const registration = activeMigrationRuns.claim(record.id)!;
      createMigrationRunFinisher(() => {}).settleResult(record.id, registration.token, result);
      expect(shouldQueueMigration({ ...record, id: "unrelated" })).toBe(false);
      for (const attempt of [result, await run()]) {
        expect(attempt.state).toBe("reconciliation_required");
        expect(attempt.failureReason).toContain("exporter cleanup");
        expect(attempt.failureReason).not.toContain("inert-private-detail");
      }
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        id: "original",
        exporterJobId: "old-export",
        phase: "reconciliation_required",
      });
      expect(calls).toEqual([
        "inspect old-export",
        "stop old-export",
        "remove old-export",
        "remove old-export",
      ]);
      refuseCleanup = false;
      expect((await run()).state).toBe("succeeded");
      expect(calls.slice(4)).toEqual([
        "remove old-export",
        "submit",
        "inspect new-export",
        "remove new-export",
      ]);
    },
  );
  test.each([false, true])(
    "Bitbucket sends approved archive mappings upfront; remaining conflict: %s",
    async (blocked) => {
      writeFileSync(archivePath, await ownedArchive("https://bb/org", "https://bb/project"));
      const record = migration("bitbucket-upfront");
      record.sourceProvider = "bitbucket-server";
      record.sourceApiUrl = "https://bb/rest/api/1.0";
      record.batchId = "bitbucket-batch";
      insertMigration(record);
      const sibling = {
        ...record,
        id: "queued-sibling",
        state: "queued" as const,
        sourceRepo: "other",
        targetRepo: "other",
      };
      insertMigration(sibling);
      saveApprovedMapping({
        targetApiUrl: record.targetApiUrl,
        targetOrg: record.targetOrg,
        sourceKind: "ghe-migrator:bitbucket-server:team",
        sourceIdentity: mappingKey(record.sourceApiUrl, "known"),
        targetLogin: "approved-team",
      });
      const source = adapter({
        submit: async (request) => {
          expect(request.migrationId).toBe(record.id);
          return { jobId: "export-job" };
        },
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      });
      source.provider = "bitbucket-server";
      const ssh = source.createSshClient({} as never);
      const calls: string[] = [];
      const csv =
        "model_name,source_url,target_url,state\nrepository,https://bb/project,,exported\nteam,https://bb/admin/groups/view?name=known#PROJ,,exported\n";
      source.localMappingRecords = async (path) => {
        expect(path).toBe(archivePath);
        calls.push("local");
        if (blocked) throw new Error("Archive manifests not available");
        return csv;
      };
      ssh.mappingRecords = async (_guid, include) => {
        expect(include).toBe(true);
        calls.push("audit");
        return {
          stdout: blocked
            ? csv + "team,https://bb/admin/groups/view?name=unknown#PROJ,,exported\n"
            : csv.replace(
                "known#PROJ,,exported",
                "known#PROJ,https://ghes.example/orgs/target/teams/approved-team," +
                  (calls.includes("import") ? "merged" : "merge"),
              ),
          stderr: "",
        };
      };
      ssh.map = async (_guid, csv) => {
        calls.push("map");
        expect(csv).toContain(
          "https://bb/admin/groups/view?name=known#PROJ,https://ghes.example/orgs/target/teams/approved-team,merge",
        );
        expect(csv).not.toContain("https://bb/admin/groups/view?name=unknown#PROJ");
        return { stdout: "", stderr: "" };
      };
      ssh.conflicts = async () => {
        calls.push("conflicts");
        return {
          stdout: blocked
            ? "model_name,source_url,target_url,recommended_action\nteam,https://bb/admin/groups/view?name=unknown#PROJ,,merge\n"
            : "",
          stderr: "",
        };
      };
      ssh.import = async () => {
        calls.push("import");
        return { stdout: "", stderr: "" };
      };
      source.createSshClient = () => ssh;
      const result = await runExporterGhesMigration(
        { id: record.id, sourceProvider: record.sourceProvider, emit: () => {} },
        source,
      );
      expect(calls).toEqual(
        blocked ? ["local", "audit"] : ["local", "map", "conflicts", "audit", "import", "audit"],
      );
      // The unapproved team is a missing decision, named; nothing was imported.
      expect(result.state).toBe(blocked ? "reconciliation_required" : "succeeded");
      if (blocked)
        expect(result.failureReason).toBe(
          "1 decision needed before GHES import migration-guid-123: unknown has no approved mapping. Nothing was imported. The prepared archive is kept on GHES.",
        );
      expect(getGhesImportJobByMigrationId(sibling.id)).toBeNull();
    },
  );
  test.each(["admin", "assigned", "superseded"])(
    "checkpoints exporter, transfer, prepare, import, audit, and unlock with %s approval",
    checkImport,
  );
  async function checkImport(approval: string) {
    const record = migration("ghes-success");
    if (approval !== "admin") {
      record.ownerUserId = "operator";
      record.requestOptions = JSON.stringify({
        assignedPeople: [
          [
            mappingKey(record.sourceApiUrl, "alice"),
            approval === "assigned" ? "octocat" : "oldChoice",
          ],
        ],
      });
    }
    insertMigration(record);
    const worker: ExporterWorker = {
      submit: async () => ({ jobId: "export-job" }),
      inspect: async (jobId) => ({
        jobId,
        state: "succeeded",
        archive: { path: archivePath, sha256: "a".repeat(64) },
      }),
      cancel: async () => {},
    };
    const source = adapter(worker);
    const ssh = source.createSshClient({} as never);
    const calls: string[] = [];
    let mapped = false;
    if (approval !== "assigned")
      saveApprovedMapping({
        targetApiUrl: record.targetApiUrl,
        targetOrg: record.targetOrg,
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
        targetLogin: "octocat",
      });
    ssh.conflicts = async () => {
      calls.push("conflicts-start");
      await Promise.resolve();
      calls.push("conflicts-end");
      return {
        stdout: mapped
          ? "model_name,source_url,target_url,recommended_action\n"
          : "model_name,source_url,target_url,recommended_action\nuser,https://gitlab.example/users/alice,,rename\n",
        stderr: "",
      };
    };
    ssh.mappingRecords = async () => {
      calls.push("audit");
      return {
        stdout:
          "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,,exported\nuser,https://gitlab.example/users/alice," +
          (mapped ? "https://ghes.example/octocat,map" : ",exported") +
          "\n",
        stderr: "",
      };
    };
    ssh.map = async (_guid, csv) => {
      expect(csv).toContain(
        "user,https://gitlab.example/users/alice,https://ghes.example/octocat,map",
      );
      mapped = true;
      return { stdout: "", stderr: "" };
    };
    ssh.unlock = async () => {
      calls.push("unlock");
      return { stdout: "", stderr: "" };
    };
    ssh.disconnect = () => {
      calls.push("disconnect");
    };
    source.fetchTargetCounts = async (completed) => {
      expect(completed.state).toBe("succeeded");
      expect(completed.targetOrg).toBe(record.targetOrg);
      expect(completed.targetRepo).toBe(record.targetRepo);
      calls.push("counts");
      return targetCounts;
    };
    source.createSshClient = () => ssh;
    const result = await runExporterGhesMigration(
      { id: record.id, sourceProvider: "gitlab", emit: insertEvent },
      source,
    );
    expect(result.state).toBe("succeeded");
    expect(result.targetCounts).toEqual(targetCounts);
    expect(
      getEvents(record.id).flatMap((event) =>
        event.eventType === "step" ? [[event.payload.executorPhase, event.phase]] : [],
      ),
    ).toEqual([
      ["exporting", "EXPORTING"],
      ["archive_ready", "EXPORTING"],
      ["transferring", null],
      ["preparing", null],
      ["mapping", null],
      ["mapping", null],
      ["mapping", null],
      ["importing", "IMPORTING_GIT"],
      ["auditing", null],
      ["unlocking", null],
      ["succeeded", "SUCCEEDED"],
    ]);
    expect(getGhesImportJobByMigrationId(record.id)?.phase).toBe("succeeded");
    expect(calls).toEqual([
      "audit",
      "conflicts-start",
      "conflicts-end",
      "audit",
      "unlock",
      "disconnect",
      "counts",
    ]);
    expect(listIdentityMappings(record.targetApiUrl, record.targetOrg)).toMatchObject(
      approval === "assigned"
        ? []
        : [
            {
              sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
              targetLogin: "octocat",
              status: "approved",
            },
          ],
    );
  }

  test("resolves team conflicts revealed by organization mapping before importing", async () => {
    const record = migration("ghes-team-conflict");
    insertMigration(record);
    saveApprovedMapping({
      targetApiUrl: record.targetApiUrl,
      targetOrg: record.targetOrg,
      sourceKind: `ghe-migrator:${record.sourceProvider}:team`,
      sourceIdentity: mappingKey("https://gitlab.example/api/v4", "admin"),
      targetLogin: "approved-team",
    });
    const source = adapter({
      submit: async () => ({ jobId: "export-job" }),
      inspect: async (jobId) => ({
        jobId,
        state: "succeeded",
        archive: { path: archivePath, sha256: "a".repeat(64) },
      }),
      cancel: async () => {},
    });
    const ssh = source.createSshClient({} as never);
    const header = "model_name,source_url,target_url,recommended_action\n";
    const conflicts = [
      `${header}team,https://gitlab.example/groups/admin,https://ghes.example/orgs/target/teams/admin,merge\n`,
      header,
    ];
    const calls: string[] = [];
    ssh.conflicts = async () => {
      const stdout = conflicts.shift();
      if (stdout === undefined) throw new Error("Unexpected conflict lookup");
      calls.push("conflicts");
      return { stdout, stderr: "" };
    };
    ssh.mappingRecords = async () => ({
      stdout: calls.includes("import")
        ? "model_name,source_url,target_url,state\nteam,https://gitlab.example/groups/admin,https://ghes.example/orgs/target/teams/approved-team,merged\n"
        : `${header.replace("recommended_action", "state")}organization,https://gitlab.example/group,https://ghes.example/group,import\nrepository,https://gitlab.example/group/project,,rename\n` +
          (calls.includes("merge-team")
            ? "team,https://gitlab.example/groups/admin,https://ghes.example/orgs/target/teams/approved-team,merge\n"
            : ""),
      stderr: "",
    });
    ssh.map = async (_guid, csv) => {
      calls.push(csv.includes("team,") ? "merge-team" : "map-organization");
      if (csv.includes("team,"))
        expect(csv).toContain(`/orgs/${record.targetOrg}/teams/approved-team,merge`);
      return { stdout: "", stderr: "" };
    };
    ssh.import = async () => {
      expect(conflicts).toHaveLength(0);
      calls.push("import");
      return { stdout: "", stderr: "" };
    };
    source.createSshClient = () => ssh;

    const result = await runExporterGhesMigration(
      { id: record.id, sourceProvider: record.sourceProvider, emit: () => {} },
      source,
    );

    expect(result.state).toBe("succeeded");
    expect(calls).toEqual(["map-organization", "conflicts", "merge-team", "conflicts", "import"]);
    expect(result.targetCounts).toEqual(targetCounts);
  });

  test.each([
    { changing: false, cancel: false, expectedPasses: 2 },
    { changing: true, cancel: false, expectedPasses: 3 },
    { changing: false, cancel: true, expectedPasses: 1 },
  ])(
    "does not import unresolved or cancelled mapping passes (%j)",
    async ({ changing, cancel, expectedPasses }) => {
      const record = migration("ghes-persistent-conflict");
      insertMigration(record);
      for (let index = 0; index <= 3; index++) {
        saveApprovedMapping({
          targetApiUrl: record.targetApiUrl,
          targetOrg: record.targetOrg,
          sourceKind: `ghe-migrator:${record.sourceProvider}:team`,
          sourceIdentity: mappingKey(record.sourceApiUrl, `admin-${index}`),
          targetLogin: "admin",
        });
      }
      const source = adapter({
        submit: async () => ({ jobId: "export-job" }),
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      });
      const ssh = source.createSshClient({} as never);
      const claim = activeMigrationRuns.claim(record.id)!;
      let passes = 0;
      let imported = false;
      ssh.conflicts = async () => {
        if (cancel && passes > 0) activeMigrationRuns.abort(record.id);
        return {
          stdout: `model_name,source_url,target_url,recommended_action\nteam,https://gitlab.example/groups/admin-${changing ? passes : 0},https://ghes.example/orgs/target/teams/admin,merge\n`,
          stderr: "",
        };
      };
      ssh.map = async () => {
        passes += 1;
        return { stdout: "", stderr: "" };
      };
      ssh.import = async () => {
        imported = true;
        return { stdout: "", stderr: "" };
      };
      source.createSshClient = () => ssh;

      const result = await runExporterGhesMigration(
        {
          id: record.id,
          sourceProvider: record.sourceProvider,
          signal: claim.signal,
          emit: () => {},
        },
        source,
      );

      createMigrationRunFinisher(() => {}).settleResult(record.id, claim.token, result);
      expect(isGhesSlotHeld()).toBe(cancel);
      expect(passes).toBe(expectedPasses);
      expect(imported).toBe(false);
      expect(result.state).toBe("reconciliation_required");
      expect(result.failureReason).toContain(cancel ? "aborted" : "GHES conflicts remain");
      expect(result.targetCounts).toBeNull();
    },
  );

  test("preserves successful Bitbucket imports when resource counts are unavailable", async () => {
    writeFileSync(archivePath, await ownedArchive("https://bb/org", "https://bb/project"));
    const record = {
      ...migration("ghes-counts-unavailable"),
      sourceProvider: "bitbucket-server" as const,
    };
    insertMigration(record);
    const source = adapter({
      submit: async () => ({ jobId: "export-job" }),
      inspect: async (jobId) => ({
        jobId,
        state: "succeeded",
        archive: { path: archivePath, sha256: "a".repeat(64) },
      }),
      cancel: async () => {},
    });
    source.provider = "bitbucket-server";
    source.fetchTargetCounts = async () => {
      throw new Error("private upstream diagnostic");
    };
    const ssh = source.createSshClient({} as never);
    ssh.mappingRecords = async () => ({
      stdout: "model_name,source_url,target_url,state\nrepository,https://bb/project,,exported\n",
      stderr: "",
    });
    source.createSshClient = () => ssh;
    const events: MigrationEvent[] = [];

    const result = await runExporterGhesMigration(
      { id: record.id, sourceProvider: record.sourceProvider, emit: (event) => events.push(event) },
      source,
    );

    expect(result).toMatchObject({ state: "succeeded", failureReason: null, targetCounts: null });
    expect(getGhesImportJobByMigrationId(record.id)?.phase).toBe("succeeded");
    expect(events.at(-1)).toMatchObject({
      eventType: "step",
      payload: {
        message: expect.stringContaining("target resource counts could not be collected"),
      },
    });
    expect(JSON.stringify(events)).not.toContain("private upstream diagnostic");
  });

  test("saves unresolved GHES users without guessing their target", async () => {
    const record = migration("ghes-conflict");
    insertMigration(record);
    const worker: ExporterWorker = {
      submit: async () => ({ jobId: "export-job" }),
      inspect: async (jobId) => ({
        jobId,
        state: "succeeded",
        archive: { path: archivePath, sha256: "a".repeat(64) },
      }),
      cancel: async () => {},
    };
    const source = adapter(worker);
    const ssh = source.createSshClient({} as never);
    ssh.conflicts = async () => ({
      stdout:
        "model_name,source_url,target_url,recommended_action\nuser,https://gitlab.example/users/alice,,rename\n",
      stderr: "",
    });

    source.createSshClient = () => ssh;
    const result = await runExporterGhesMigration(
      { id: record.id, sourceProvider: "gitlab", emit: () => {} },
      source,
    );
    expect(result.state).toBe("failed");
    expect(listIdentityMappings(record.targetApiUrl, record.targetOrg)).toMatchObject([
      {
        sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
        targetLogin: null,
        status: "unmapped",
      },
    ]);
  });

  test.each(["late-missing", "late-unmapped", "late-valid"])(
    "validates and discovers users on the %s conflict pass",
    async (scenario) => {
      const record = migration("ghes-missing-user");
      insertMigration(record);
      const worker: ExporterWorker = {
        submit: async () => ({ jobId: "export-job" }),
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      };
      const source = adapter(worker);
      const ssh = source.createSshClient({} as never);
      if (scenario !== "late-unmapped")
        saveApprovedMapping({
          targetApiUrl: record.targetApiUrl,
          targetOrg: record.targetOrg,
          sourceKind: "ghe-migrator:gitlab",
          sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
          targetLogin: "missing",
        });
      const header = "model_name,source_url,target_url,recommended_action\n";
      const user = `${header}user,https://gitlab.example/users/alice,,rename\n`;
      const csvs = [user, header];
      const calls: string[] = [];
      const records = ssh.mappingRecords;
      ssh.mappingRecords = async (...args) => {
        const result = await records(...args);
        if (calls.includes("map-user"))
          result.stdout +=
            "user,https://gitlab.example/users/alice,https://ghes.example/missing,map\n";
        return result;
      };
      ssh.conflicts = async () => ({ stdout: csvs.shift() ?? header, stderr: "" });
      ssh.map = async (_, csv) => {
        calls.push(csv.includes("user,") ? "map-user" : "map-org");
        return { stdout: "", stderr: "" };
      };
      ssh.import = async () => {
        calls.push("import");
        return { stdout: "", stderr: "" };
      };
      source.createSshClient = () => ssh;
      source.verifyTargetUser = async () => {
        calls.push("verify");
        if (scenario !== "late-valid") throw new Error("Target user not found");
      };
      const result = await runExporterGhesMigration(
        { id: record.id, sourceProvider: "gitlab", emit: () => {} },
        source,
      );
      if (scenario === "late-valid") {
        expect(result.state).toBe("succeeded");
        expect(calls).toEqual(["map-org", "verify", "map-user", "import"]);
      } else if (scenario === "late-unmapped") {
        expect(listIdentityMappings(record.targetApiUrl, record.targetOrg)).toMatchObject([
          {
            status: "unmapped",
            sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
          },
        ]);
        expect(result.state).toBe("failed");
        expect(result.failureReason).toContain("1 decision needed before GHES import");
        expect(calls).toEqual(["map-org"]);
      } else {
        expect(result.failureReason).toContain("migration-guid-123 reached");
        expect(calls).toEqual(["map-org", "verify"]);
      }
    },
  );

  test.each([
    ["Exporter container stopped unexpectedly", "Exporter container stopped unexpectedly"],
    ["Exporter container exited unsuccessfully", "Exporter container exited unsuccessfully"],
    ["Exporter archive is not a regular file", "Exporter archive is not a regular file"],
    ["Authorization: Bearer inert-placeholder", "Exporter job failed"],
  ])("retains only curated exporter failures: %s", async (diagnostic, expected) => {
    const record = migration("export-failed");
    insertMigration(record);
    const source = adapter({
      submit: async () => ({ jobId: "export" }),
      inspect: async (jobId) => ({ jobId, state: "failed", failureReason: diagnostic }),
      cancel: async () => {},
    });
    const result = await runExporterGhesMigration(
      { id: record.id, sourceProvider: record.sourceProvider, emit: insertEvent },
      source,
    );
    const failureReason = `GitLab export failed: ${expected}`;
    expect(result).toMatchObject({ state: "failed", failureReason });
    expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
      phase: "failed",
      failureReason,
    });
    expect(JSON.stringify(getEvents(record.id))).not.toContain("inert-placeholder");
  });

  test.each([true, false])(
    "persists a prepare failure without a GUID, known busy rejection: %s",
    async (busy) => {
      const record = migration("prepare");
      insertMigration(record);
      const source = adapter({
        submit: async () => ({ jobId: "export" }),
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      });
      const ssh = source.createSshClient({} as never);
      ssh.prepare = async () => {
        if (busy) throw new GhesMigratorBusyError();
        throw Object.assign(
          new Error("Authorization: Bearer inert-test-token", {
            cause: new Error("https://fixture.invalid/archive?signature=inert"),
          }),
          { status: 503 },
        );
      };
      source.createSshClient = () => ssh;
      const result = await runExporterGhesMigration(
        { id: record.id, sourceProvider: record.sourceProvider, emit: insertEvent },
        source,
      );
      if (!busy)
        expect(result.failureReason).toBe(
          "GHES import reached preparing. Operation failed (HTTP 503)",
        );
      const registration = activeMigrationRuns.claim(record.id)!;
      createMigrationRunFinisher(() => {}).settleResult(record.id, registration.token, result);
      expect(getMigration(record.id)?.failureReason).toBe(result.failureReason);
      expect(JSON.stringify(getEvents(record.id))).not.toMatch(/Authorization|inert|signature/);
      expect(result.state).toBe(busy ? "failed" : "reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        failureReason: result.failureReason,
        phase: busy ? "failed" : "preparing",
        ghesImportId: null,
      });
    },
  );

  test("does not replay an import interrupted at an ambiguous checkpoint", async () => {
    const record = migration("ghes-ambiguous");
    insertMigration(record);
    const now = new Date().toISOString();
    insertGhesImportJob({
      id: "job",
      migrationId: record.id,
      phase: "importing",
      exporterJobId: "export-job",
      archivePath: archivePath,
      archiveSha256: "a".repeat(64),
      ghesImportId: "migration-guid-123",
      sourceWasArchived: true,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    });

    const worker: ExporterWorker = {
      submit: async () => ({ jobId: "unused" }),
      inspect: async () => ({ jobId: "unused", state: "running" }),
      cancel: async () => {},
    };
    const result = await resumeExporterGhesMigration(record, () => {}, undefined, adapter(worker));
    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toContain("ambiguous ghe-migrator importing");
  });

  test.each(["failed", "cancelled", "reconciliation_required"] as const)(
    "keeps a legacy %s job with an uncertain GUID",
    async (phase) => {
      const record = migration("legacy-guid");
      insertMigration(record);
      const now = new Date().toISOString();
      insertGhesImportJob({
        id: "old-job",
        migrationId: record.id,
        phase,
        exporterJobId: "export",
        archivePath: archivePath,
        archiveSha256: "a".repeat(64),
        ghesImportId: "already-prepared",
        sourceWasArchived: true,
        failureReason: null,
        createdAt: now,
        updatedAt: now,
      });
      let submitted = 0;
      const source = adapter({
        submit: async () => {
          submitted++;
          return { jobId: "new" };
        },
        inspect: async () => ({ jobId: "new", state: "running" }),
        cancel: async () => {},
      });
      expect(
        (
          await runExporterGhesMigration(
            { id: record.id, sourceProvider: record.sourceProvider, emit: () => {} },
            source,
          )
        ).state,
      ).toBe("reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)?.ghesImportId).toBe("already-prepared");
      expect(submitted).toBe(0);
    },
  );

  test.each(["auditing", "unlocking", "cancel-after-import", "source-unlock"] as const)(
    "continues with the same GHES GUID after %s without re-importing",
    async (failure) => {
      const record = { ...migration("post-import"), sourceProvider: "bitbucket-server" as const };
      insertMigration(record);
      let imports = 0;
      const expectedGuid = "migration-guid-123";
      const source = adapter({
        submit: async () => ({ jobId: "export" }),
        inspect: async (jobId) => ({
          jobId,
          state: "succeeded",
          archive: { path: archivePath, sha256: "a".repeat(64) },
        }),
        cancel: async () => {},
      });
      source.provider = record.sourceProvider;
      source.localMappingRecords = async () =>
        "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,,exported\n";
      const ssh = source.createSshClient({} as never);
      source.createSshClient = () => ssh;
      const cancel = new AbortController();
      let fail = true;
      if (failure === "source-unlock") {
        source.sourceWasLocked = async () => false;
        source.unlockSource = async () => {
          if (fail) throw new Error("Fixture disconnected");
        };
      }
      ssh.import = async (_path, guid) => {
        expect(guid).toBe(expectedGuid);
        imports++;
        if (failure === "cancel-after-import") cancel.abort();
        return { stdout: "", stderr: "" };
      };
      for (const [method, phase] of [
        ["auditFailures", "auditing"],
        ["unlock", "unlocking"],
      ] as const) {
        ssh[method] = async (guid) => {
          expect(guid).toBe(expectedGuid);
          if (fail && failure === phase) throw new Error("Fixture disconnected");
          return { stdout: "", stderr: "" };
        };
      }
      const options = { id: record.id, sourceProvider: record.sourceProvider, emit: () => {} };
      expect(
        (await runExporterGhesMigration({ ...options, signal: cancel.signal }, source)).state,
      ).toBe("reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        phase:
          failure === "source-unlock"
            ? "succeeded"
            : failure === "unlocking"
              ? "unlocking"
              : "auditing",
        ghesImportId: expectedGuid,
      });
      fail = false;
      expect((await runExporterGhesMigration(options, source)).state).toBe("succeeded");
      expect(imports).toBe(1);
    },
  );

  test("hands an active Bitbucket exporter to recovery when its run is retired", async () => {
    const record = {
      ...migration("bitbucket-active"),
      sourceProvider: "bitbucket-server" as const,
    };
    insertMigration(record);
    const now = new Date().toISOString();
    insertGhesImportJob({
      id: "job",
      migrationId: record.id,
      phase: "exporting",
      exporterJobId: "saved-export",
      archivePath: null,
      archiveSha256: null,
      ghesImportId: null,
      sourceWasArchived: false,
      failureReason: null,
      createdAt: now,
      updatedAt: now,
    });
    const calls: string[] = [];
    const source = adapter({
      submit: async () => {
        calls.push("submit");
        return { jobId: "second-export" };
      },
      inspect: async (jobId) => {
        calls.push(`inspect ${jobId}`);
        return { jobId, state: "running" };
      },
      cancel: async (jobId) => {
        calls.push(`stop ${jobId}`);
      },
      cleanup: async (jobId) => {
        calls.push(`remove ${jobId}`);
      },
    });
    source.provider = "bitbucket-server";
    source.displayName = "Bitbucket Server";
    source.unlockSource = async () => {
      calls.push("unlock source");
    };
    // The exporter keeps running; only this process's wait is interrupted.
    source.wait = (_milliseconds, signal) =>
      new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

    for (const attempt of [1, 2]) {
      const controller = new AbortController();
      const resumed = resumeExporterGhesMigration(record, () => {}, controller.signal, source);
      await Bun.sleep(0);
      controller.abort(new MigrationRetired());
      const result = await resumed;
      expect(result.state, `attempt ${attempt}`).not.toBe("cancelled");
      expect(getMigration(record.id)).toMatchObject({ state: "running", failureReason: null });
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject({
        phase: "exporting",
        exporterJobId: "saved-export",
        failureReason: null,
      });
    }

    // Recovery reconnected to the same exporter twice and never touched it.
    expect(calls).toEqual(["inspect saved-export", "inspect saved-export"]);
  });
});

describe("dashboard command runner", () => {
  let unix: string;
  const saved = new Map<string, string | undefined>();
  beforeEach(() => {
    closeStore();
    initStore(join(scratch, "dashboard.db"), [migrateStore]);
    unix = join(scratch, "runner.sock");
    for (const [key, value] of Object.entries({
      GHES_RUNNER_SOCKET: unix,
      GHES_RUNNER_PAIR_ID: crypto.randomUUID(),
      GHES_TARGET_USERNAME: "fixture",
      GHES_TARGET_TOKEN: "inert",
      GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN fixture",
      GHES_TARGET_SSH_HOST_KEY_SHA256: "fixture-fingerprint",
    })) {
      saved.set(key, process.env[key]);
      process.env[key] = value;
    }
  });
  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test.each([
    "prepare",
    "map",
    "import",
    "audit",
    "unlock",
    "cancel",
    "busy",
    "direct",
    "failed",
  ] as const)("binds before submit and never replays after %s", async (mode) => {
    const record = {
      ...migration("runner"),
      sourceProvider: "bitbucket-server" as const,
      batchId: "first",
    };
    insertMigration(record);
    insertMigration({ ...migration("next"), batchId: "second", state: "queued" });
    const source = adapter({
      submit: async () => ({ jobId: "export" }),
      inspect: async (jobId) => ({
        jobId,
        state: "succeeded",
        archive: { path: archivePath, sha256: "a".repeat(64) },
      }),
      cancel: async () => {},
    });
    source.provider = record.sourceProvider;
    source.getConfig = getGhesTargetConnectionConfig;
    source.localMappingRecords = async () =>
      "model_name,source_url,target_url,state\nrepository,https://gitlab.example/group/project,,exported\n";
    const ssh = source.createSshClient({} as never);
    source.createSshClient = () => ssh;
    const direct: string[] = [];
    for (const method of ["prepare", "map", "import", "auditFailures", "unlock"] as const)
      ssh[method] = async () => {
        direct.push(method);
        throw new Error("direct fallback");
      };
    const pending = () =>
      getDb()
        .query("SELECT runner_binding FROM ghes_import_jobs WHERE runner_binding IS NOT NULL")
        .get();
    ssh.matchesArchive = async (_, sha) => {
      direct.push("verify");
      return !pending() && sha === "a".repeat(64);
    };
    if (mode === "direct")
      ssh.repositoryAudit = async () => {
        direct.push("read");
        expect(pending()).toBeNull();
        throw new Error("lost read");
      };
    const controller = new AbortController();
    const commands: string[] = [];
    const guid = "migration-guid-123";
    const observations: string[] = [];
    let state = "unconfirmed";
    const serve = () =>
      Bun.serve({
        unix,
        development: false,
        async fetch(req, server) {
          const input = requestSchema.parse(await req.json());
          const { binding } = input;
          const finished = { binding, state: "finished", exitCode: 0, receiptPending: false };
          if (input.action !== "submit") {
            observations.push(input.action);
            if (state === "stale")
              return Response.json({
                ...finished,
                binding: { ...binding, claimNonce: crypto.randomUUID() },
              });
            if (state === "race") getDb().run("UPDATE ghes_import_jobs SET slot_attempt='changed'");
            if (state === "race") return Response.json(finished);
            return Response.json({ ...finished, state, exitCode: state === "finished" ? 0 : null });
          }
          commands.push(binding.command);
          expect(binding.ordinal).toBe(commands.length);
          expect(pending()).toEqual({ runner_binding: JSON.stringify(binding) });
          if (binding.command === mode) {
            void server.stop(true);
            return new Response(null);
          }
          if (mode === "cancel" && binding.command === "import") controller.abort();
          if (mode === "failed")
            return Response.json({
              ...finished,
              exitCode: 2,
              result: { kind: "failed", exitCode: 2 },
            });
          const result =
            mode === "busy" && commands.length === 1
              ? { kind: "busy" }
              : binding.command === "prepare"
                ? { kind: "prepared", guid }
                : binding.command === "audit"
                  ? { kind: "audited", failures: 0 }
                  : { kind: "acknowledged" };
          return Response.json({ ...finished, result });
        },
      });
    let server = serve();
    try {
      const result = await runExporterGhesMigration(
        {
          id: record.id,
          sourceProvider: record.sourceProvider,
          signal: controller.signal,
          emit: insertEvent,
          prepareRetry: { authorized: () => true, ownsClaim: () => true },
        },
        source,
      );
      if (mode === "busy") {
        expect(commands).toEqual(["prepare", "prepare", "map", "import", "audit", "unlock"]);
        expect(direct).toEqual(["verify"]);
        expect(result.state).toBe("succeeded");
        expect(pending()).toBeNull();
        return;
      }
      expect(result.state).toBe("reconciliation_required");
      expect(direct).toEqual(mode === "direct" ? ["read"] : []);
      const phase =
        mode === "prepare" || mode === "failed"
          ? "preparing"
          : mode === "map"
            ? "mapping"
            : mode === "unlock"
              ? "unlocking"
              : mode === "audit" || mode === "direct"
                ? "auditing"
                : "importing";
      const checkpoint = { phase, ghesImportId: phase === "preparing" ? null : guid };
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject(checkpoint);
      if (mode === "import") updateMigrationState(record.id, result.state);
      else {
        closeStore();
        initStore(join(scratch, "dashboard.db"), [migrateStore]);
      }
      expect(getMigration(record.id)?.state).toBe("reconciliation_required");
      expect(hasUnexpectedDispatchCheckpoint(record.id, "recovery")).toBe(true);
      expect(isGhesSlotHeld()).toBe(true);
      if (mode === "direct") {
        expect(pending()).toBeNull();
        expect(await reconcileRunnerReceipt(new AbortController().signal)).toBeUndefined();
        return;
      }
      expect(requiresManualImportReview(record.id)).toBeTrue();
      expect(() => confirmRestart(record.id, "target/project")).toThrow();
      if (mode === "cancel") expect(commands).toEqual(["prepare", "map", "import"]);
      const reconcile = () => reconcileRunnerReceipt(new AbortController().signal);
      if (commands.at(-1) === mode) {
        await server.stop(true);
        rmSync(unix, { force: true });
        await expect(reconcile()).rejects.toThrow();
        expect(isGhesSlotHeld()).toBeTrue();
        server = serve();
      }
      const pair = process.env.GHES_RUNNER_PAIR_ID!;
      const socket = process.env.GHES_RUNNER_SOCKET!;
      delete process.env.GHES_RUNNER_PAIR_ID;
      delete process.env.GHES_RUNNER_SOCKET;
      expect(await reconcile()).toBeUndefined();
      expect(isGhesSlotHeld()).toBeTrue();
      process.env.GHES_RUNNER_SOCKET = socket;
      process.env.GHES_RUNNER_PAIR_ID = crypto.randomUUID();
      expect(await reconcile()).toBeFalse();
      process.env.GHES_RUNNER_PAIR_ID = pair;
      const active = activeMigrationRuns.claim(record.id)!;
      try {
        expect(await reconcile()).toBeFalse();
      } finally {
        activeMigrationRuns.finish(record.id, active.token);
      }
      for (state of ["unconfirmed", "dispatched", "missing", "stale"]) {
        await reconcile().catch(() => false);
        expect(isGhesSlotHeld()).toBeTrue();
      }
      if (mode === "audit") {
        state = "race";
        expect(await reconcile()).toBeFalse();
        expect(isGhesSlotHeld()).toBeTrue();
        return;
      }
      state =
        mode === "prepare"
          ? "never_started"
          : mode === "failed"
            ? "operator_confirmed_inactive"
            : "finished";
      const launched: string[] = [];
      activeMigrationRuns.enqueue("next", { sourceRepo: "group/next", targetOrg: "target" });
      const drain = () =>
        drainMigrationQueue((id) => {
          launched.push(id);
          return true;
        });
      drain();
      expect(launched).toEqual([]);
      const done = Promise.withResolvers<void>();
      const release = () => {
        drain();
        done.resolve();
      };
      watchRunnerReceipts(release);
      watchRunnerReceipts(release);
      await done.promise;
      expect(await reconcile()).toBeUndefined();
      drain();
      expect(launched).toEqual(["next"]);
      expect(observations).toEqual(Array(5).fill("fence"));
      expect(getDb().query("SELECT release_evidence FROM ghes_import_jobs").get()).toEqual({
        release_evidence: state,
      });
      expect(hasUnexpectedDispatchCheckpoint(record.id, "restart")).toBeTrue();
      expect(getMigration(record.id)?.state).toBe("reconciliation_required");
      expect(getGhesImportJobByMigrationId(record.id)).toMatchObject(checkpoint);
      expect(requiresManualImportReview(record.id)).toBeTrue();
    } finally {
      activeMigrationRuns.dropQueued("next");
      await server.stop(true);
    }
  });
});
