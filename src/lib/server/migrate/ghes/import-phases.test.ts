// Characterization of the GHES import sequence: which durable phase guards each
// remote call, where each checkpoint resumes, how server retirement differs from
// operator cancellation, and which uncertain writes require reconciliation.
// Every remote collaborator is an in-process fake; nothing reaches a provider.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Migration } from "$lib/migrate/types";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { authStore } from "$lib/server/core/auth/schema";
import { createUser } from "$lib/server/core/auth/users";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { KnownFailure } from "$lib/server/core/known-failure";
import { mappingKey } from "$lib/source/mapping-key";
import { saveApprovedMapping } from "../database/identity-mappings.fixture";
import {
  deleteGhesImportJob,
  getGhesImportJobByMigrationId,
  insertGhesImportJob,
} from "../database/import-jobs";
import {
  getMigration,
  insertMigration,
  isGhesSlotHeld,
  resetMigration,
  updateMigrationState,
} from "../database/migrations";
import { emptyGitLabRoles } from "../database/saved-destination.fixture";
import { migrateStore, pruneTerminalMigrationHistory } from "../database/schema";
import {
  approveVerification,
  claimVerificationSend,
  readVerification,
  verificationReview,
} from "../database/verification-hold";
import { exporterHostOverride } from "../exporters/source-host";
import { ExporterOwnershipError, type ExporterWorker } from "../exporters/worker";
import { cancel, confirmRestart, restart } from "../manager";
import { activeMigrationRuns } from "../runs/active";
import { settleGroup } from "../runs/grouped-dispatch";
import { claimNextGroupedImport } from "../runs/queue";
import { MigrationRetired } from "../runs/retirement";
import { recoverInterruptedMigrations } from "../runs/startup-recovery";
import { importedRepository, privateArchive } from "./archive.fixture";
import {
  type ExporterGhesSourceAdapter,
  type GhesImportClient,
  GhesImportDiagnostic,
  resumeExporterGhesMigration,
  runExporterGhesMigration,
} from "./import";
import type { GhesImportJob, GhesImportJobPhase } from "./job";

const GUID = "migration-guid-123";
const SHA = "a".repeat(64);
const EMPTY = { stdout: "", stderr: "" };

let scratch: string;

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

interface Harness {
  record: Migration;
  calls: string[];
  source: ExporterGhesSourceAdapter;
  worker: ExporterWorker;
  ssh: GhesImportClient;
  archivePath: string;
  run(signal?: AbortSignal): Promise<Migration>;
  resume(signal?: AbortSignal): Promise<Migration>;
}

/**
 * Records every collaborator call as `name@phase`, where phase is the durable
 * import-job phase at the moment of the call, so tests can assert that each
 * checkpoint was written before the remote step it protects.
 */
function harness(
  id: string,
  options = {},
  sourceRepo = "project",
  provider: ExporterGhesSourceAdapter["provider"] = "gitlab",
): Harness {
  const record = migration(id);
  record.sourceProvider = provider;
  record.sourceRepo = sourceRepo;
  record.requestOptions = JSON.stringify(options);
  insertMigration(record, true, emptyGitLabRoles(record));
  const calls: string[] = [];
  const archivePath = join(scratch, `${id}.tar.gz`);
  writeFileSync(archivePath, privateArchive);
  const at = () => {
    const job = getGhesImportJobByMigrationId(record.id);
    return job ? job.phase : "none";
  };
  const log = (name: string) => calls.push(`${name}@${at()}`);
  const worker: ExporterWorker = {
    submit: async () => {
      log("worker.submit");
      return { jobId: "new-export" };
    },
    inspect: async (jobId) => {
      log(`worker.inspect ${jobId}`);
      if (!existsSync(archivePath)) writeFileSync(archivePath, privateArchive);
      return { jobId, state: "succeeded", archive: { path: archivePath, sha256: SHA } };
    },
    cancel: async (jobId) => {
      log(`worker.cancel ${jobId}`);
    },
    cleanup: async (jobId) => {
      log(`worker.cleanup ${jobId}`);
    },
  };
  const ssh: GhesImportClient = {
    connect: async () => {
      log("ssh.connect");
    },
    disconnect: () => {
      log("ssh.disconnect");
    },
    remoteArchivePath: () => "/remote/archive.tar.gz",
    availableUploadBytes: async () => 1e9,
    uploadArchive: async () => {
      log("ssh.upload");
      return "/remote/archive.tar.gz";
    },
    prepare: async () => {
      log(`ssh.prepare guid=${getGhesImportJobByMigrationId(record.id)?.ghesImportId}`);
      return GUID;
    },
    conflicts: async () => {
      log("ssh.conflicts");
      return EMPTY;
    },
    mappingRecords: async () => {
      log("ssh.mappingRecords");
      return importedRepository;
    },
    map: async () => {
      log("ssh.map");
      return EMPTY;
    },
    import: async () => {
      log("ssh.import");
      return EMPTY;
    },
    repositoryAudit: async () => importedRepository,
    auditFailures: async () => {
      log("ssh.auditFailures");
      return EMPTY;
    },
    unlock: async () => {
      log("ssh.unlock");
      return EMPTY;
    },
    removeArchive: async () => {
      log("ssh.removeArchive");
      return EMPTY;
    },
  };
  const source: ExporterGhesSourceAdapter = {
    provider,
    displayName: "GitLab",
    getConfig: () =>
      ({
        profile: { apiUrl: "https://ghes.example/api/v3", webUrl: "https://ghes.example" },
      }) as never,
    assertSource: () => {},
    createWorker: () => worker,
    createSshClient: () => ssh,
    verifyTargetUser: async (_config, login) => {
      log(`source.verify ${login}`);
    },
    readImportedRepository: async (_config, owner, name) => ({ owner, name, type: "Organization" }),
    fetchTargetCounts: async () => ({
      commits: 0,
      branches: 0,
      tags: 0,
      issues: 0,
      pullRequests: 0,
      releases: 0,
    }),
    sourceWasLocked: async () => {
      log("source.sourceWasLocked");
      return true;
    },
    wait: async () => {},
  };
  return {
    record,
    calls,
    source,
    worker,
    ssh,
    archivePath,
    run: (signal) =>
      runExporterGhesMigration(
        { id: record.id, sourceProvider: record.sourceProvider, emit: () => {}, signal },
        source,
      ),
    resume: (signal) => resumeExporterGhesMigration(record, () => {}, signal, source),
  };
}

/** Adds an unlock that records its calls, for a source that was not locked before export. */
function withSourceUnlock(h: Harness, fail = false): void {
  h.source.sourceWasLocked = async () => {
    h.calls.push("source.sourceWasLocked");
    return false;
  };
  h.source.unlockSource = async () => {
    h.calls.push("source.unlock");
    if (fail) throw new Error("inert-private-detail");
  };
}

function seedJob(h: Harness, phase: GhesImportJobPhase, overrides: Partial<GhesImportJob> = {}) {
  const now = new Date().toISOString();
  insertGhesImportJob({
    id: "saved-job",
    migrationId: h.record.id,
    phase,
    exporterJobId: "old-export",
    archivePath: h.archivePath,
    archiveSha256: SHA,
    ghesImportId: null,
    sourceWasArchived: true,
    failureReason: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function job(h: Harness) {
  return getGhesImportJobByMigrationId(h.record.id);
}

function pipelineStep(h: Harness): unknown {
  return (
    getDb().prepare("SELECT pipeline_step FROM migrations WHERE id = ?").get(h.record.id) as {
      pipeline_step: unknown;
    }
  ).pipeline_step;
}

const AFTER_ARCHIVE_READY = [
  "ssh.connect@archive_ready",
  "ssh.upload@transferring",
  `ssh.prepare guid=null@preparing`,
  "ssh.mappingRecords@preparing",
  "ssh.map@mapping",
  "ssh.conflicts@mapping",
  "ssh.mappingRecords@mapping",
  "ssh.import@importing",
  "ssh.auditFailures@auditing",
  "ssh.unlock@unlocking",
  "ssh.removeArchive@succeeded",
  "ssh.disconnect@succeeded",
];

beforeEach(() => {
  initStore(":memory:", [migrateStore]);
  scratch = mkdtempSync(join(tmpdir(), "ghes-import-phases-"));
});
afterEach(() => {
  closeStore();
  rmSync(scratch, { recursive: true, force: true });
});

describe("GHES import phase transitions", () => {
  test("writes each checkpoint before the remote step it guards", async () => {
    const h = harness("fresh");
    saveApprovedMapping({
      targetApiUrl: h.record.targetApiUrl,
      targetOrg: h.record.targetOrg,
      sourceKind: "ghe-migrator:gitlab",
      sourceIdentity: mappingKey("https://gitlab.example/api/v4", "alice"),
      targetLogin: "octocat",
    });
    const mappingRecords = h.ssh.mappingRecords;
    h.ssh.mappingRecords = async (...args) => {
      const audit = await mappingRecords(...args);
      return {
        ...audit,
        stdout:
          audit.stdout.trimEnd() +
          "\nuser,https://gitlab.example/users/alice," +
          (mapped ? "https://ghes.example/octocat,map" : ",exported") +
          "\n",
      };
    };
    let mapped = false;
    h.ssh.conflicts = async () => {
      h.calls.push(`ssh.conflicts@${job(h)?.phase}`);
      return {
        stdout: mapped
          ? "model_name,source_url,target_url,recommended_action\n"
          : "model_name,source_url,target_url,recommended_action\nuser,https://gitlab.example/users/alice,,rename\n",
        stderr: "",
      };
    };
    h.ssh.map = async () => {
      h.calls.push(`ssh.map@${job(h)?.phase}`);
      mapped = true;
      return EMPTY;
    };

    const result = await h.run();

    expect(result).toMatchObject({ state: "succeeded", failureReason: null });
    expect(h.calls).toEqual([
      "source.sourceWasLocked@none",
      "worker.submit@exporting",
      "worker.inspect new-export@exporting",
      "worker.cleanup new-export@archive_ready",
      "ssh.connect@archive_ready",
      "ssh.upload@transferring",
      "ssh.prepare guid=null@preparing",
      "ssh.mappingRecords@preparing",
      "source.verify octocat@preparing",
      "ssh.map@mapping",
      "ssh.conflicts@mapping",
      "ssh.mappingRecords@mapping",
      "ssh.import@importing",
      "ssh.auditFailures@auditing",
      "ssh.unlock@unlocking",
      "ssh.removeArchive@succeeded",
      "ssh.disconnect@succeeded",
    ]);
    expect(job(h)).toMatchObject({
      phase: "succeeded",
      exporterJobId: "new-export",
      ghesImportId: GUID,
      archiveSha256: SHA,
      failureReason: null,
    });
    expect(pipelineStep(h)).toBe("source_export");
    expect(existsSync(h.archivePath)).toBe(false);
  });

  test("records the GUID only after prepare returns it", async () => {
    const h = harness("guid");
    const seen: (string | null | undefined)[] = [];
    h.ssh.conflicts = async () => {
      seen.push(job(h)?.ghesImportId);
      return EMPTY;
    };
    await h.run();
    expect(h.calls).toContain("ssh.prepare guid=null@preparing");
    expect(seen).toEqual([GUID]);
  });
});

describe("GHES import recovery from each checkpoint", () => {
  test.each<{
    phase: GhesImportJobPhase;
    guid: string | null;
    state: Migration["state"];
    calls: string[];
    finalPhase: GhesImportJobPhase;
    reason?: string;
  }>([
    {
      phase: "pending",
      guid: null,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: [
        "worker.cleanup old-export@pending",
        "worker.submit@exporting",
        "worker.inspect new-export@exporting",
        "worker.cleanup new-export@archive_ready",
        ...AFTER_ARCHIVE_READY,
      ],
    },
    {
      phase: "exporting",
      guid: null,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: [
        "worker.inspect old-export@exporting",
        "worker.cleanup old-export@archive_ready",
        ...AFTER_ARCHIVE_READY,
      ],
    },
    {
      phase: "archive_ready",
      guid: null,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: ["worker.cleanup old-export@archive_ready", ...AFTER_ARCHIVE_READY],
    },
    {
      phase: "transferring",
      guid: null,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: ["ssh.connect@transferring", ...AFTER_ARCHIVE_READY.slice(1)],
    },
    {
      phase: "preparing",
      guid: null,
      state: "reconciliation_required",
      finalPhase: "preparing",
      calls: [],
      reason: "GHES import reached preparing. The ghe-migrator prepare outcome was not recorded",
    },
    {
      phase: "preparing",
      guid: GUID,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: [
        "ssh.connect@preparing",
        "ssh.mappingRecords@preparing",
        ...AFTER_ARCHIVE_READY.slice(4),
      ],
    },
    {
      phase: "mapping",
      guid: GUID,
      state: "reconciliation_required",
      finalPhase: "mapping",
      calls: [],
      reason: `GHES import ${GUID} reached mapping. Unresolved checkpoint for ambiguous ghe-migrator mapping operation`,
    },
    {
      phase: "importing",
      guid: GUID,
      state: "reconciliation_required",
      finalPhase: "importing",
      calls: [],
      reason: `GHES import ${GUID} reached importing. Unresolved checkpoint for ambiguous ghe-migrator importing operation`,
    },
    {
      phase: "auditing",
      guid: GUID,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: ["ssh.connect@auditing", ...AFTER_ARCHIVE_READY.slice(8)],
    },
    {
      phase: "unlocking",
      guid: GUID,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: ["ssh.connect@unlocking", ...AFTER_ARCHIVE_READY.slice(9)],
    },
    {
      phase: "succeeded",
      guid: GUID,
      state: "succeeded",
      finalPhase: "succeeded",
      calls: [],
    },
  ])(
    "resumes a $phase checkpoint (GUID $guid)",
    async ({ phase, guid, state, calls, finalPhase, reason }) => {
      const h = harness(`resume-${phase}`);
      seedJob(h, phase, {
        ghesImportId: guid,
        ...(phase === "pending" || phase === "exporting"
          ? { archivePath: null, archiveSha256: null }
          : {}),
      });

      const result = await h.resume();

      expect(result.state).toBe(state);
      if (reason) expect(result.failureReason).toBe(reason);
      else expect(result.failureReason).toBeNull();
      expect(h.calls).toEqual(calls);
      expect(job(h)).toMatchObject({
        phase: finalPhase,
        ghesImportId: guid ?? (state === "succeeded" ? GUID : null),
        failureReason: reason ?? null,
      });
      if (phase === "pending") expect(job(h)?.id).not.toBe("saved-job");
      else expect(job(h)?.id).toBe("saved-job");
    },
  );

  test("finishes only the interrupted source unlock for a succeeded checkpoint", async () => {
    const h = harness("resume-succeeded-unlock");
    withSourceUnlock(h);
    seedJob(h, "succeeded", { ghesImportId: GUID, sourceWasArchived: false });

    const result = await h.resume();

    expect(result.state).toBe("succeeded");
    expect(h.calls).toEqual(["source.unlock"]);
    expect(job(h)?.phase).toBe("succeeded");
  });

  test.each(["failed", "cancelled", "reconciliation_required"] as const)(
    "does not restart a %s checkpoint without a GUID during recovery",
    async (phase) => {
      const h = harness(`resume-terminal-${phase}`);
      seedJob(h, phase, { failureReason: "earlier" });

      const result = await h.resume();

      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: `GHES import reached ${phase}. GHES Migration GUID is missing`,
      });
      expect(h.calls).toEqual([`ssh.connect@${phase}`, "ssh.disconnect@reconciliation_required"]);
      expect(job(h)).toMatchObject({ id: "saved-job", phase: "reconciliation_required" });
    },
  );

  test("requires reconciliation for an exporting checkpoint without a container", async () => {
    const h = harness("resume-no-container");
    seedJob(h, "exporting", { exporterJobId: null, archivePath: null, archiveSha256: null });

    const result = await h.resume();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "GHES import reached exporting. Exporter container identifier is missing",
    });
    expect(h.calls).toEqual([]);
    expect(job(h)?.phase).toBe("reconciliation_required");
  });

  test("fails an archive checkpoint whose archive path is missing", async () => {
    const h = harness("resume-no-archive");
    seedJob(h, "archive_ready", { archivePath: null });

    const result = await h.resume();

    expect(result).toMatchObject({
      state: "failed",
      failureReason: "GHES import reached archive_ready. Operation failed",
    });
    expect(h.calls).toEqual([]);
    expect(job(h)?.phase).toBe("failed");
  });
});

describe("GHES import explicit restart from a checkpoint", () => {
  test.each(["failed", "cancelled", "reconciliation_required"] as const)(
    "discards a %s checkpoint without a GUID and exports again",
    async (phase) => {
      const h = harness(`restart-${phase}`);
      seedJob(h, phase, { failureReason: "earlier" });
      h.worker.inspect = async (jobId) => {
        h.calls.push(`worker.inspect ${jobId}@${job(h)?.phase}`);
        writeFileSync(join(scratch, "second.tar.gz"), privateArchive);
        return {
          jobId,
          state: "succeeded",
          archive: { path: join(scratch, "second.tar.gz"), sha256: SHA },
        };
      };

      const result = await h.run();

      expect(result.state).toBe("succeeded");
      expect(h.calls.slice(0, 4)).toEqual([
        `worker.cleanup old-export@${phase}`,
        "worker.submit@exporting",
        "worker.inspect new-export@exporting",
        "worker.cleanup new-export@archive_ready",
      ]);
      expect(existsSync(h.archivePath)).toBe(false);
      expect(job(h)?.id).not.toBe("saved-job");
      expect(job(h)?.phase).toBe("succeeded");
    },
  );

  test("reuses the prior source lock observation when it discards a checkpoint", async () => {
    const h = harness("restart-lock");
    withSourceUnlock(h);
    seedJob(h, "failed", { sourceWasArchived: true });
    let lockedRequest: boolean | undefined;
    h.worker.submit = async (request) => {
      lockedRequest = request.lockSource;
      return { jobId: "new-export" };
    };

    expect((await h.run()).state).toBe("succeeded");
    expect(h.calls).not.toContain("source.sourceWasLocked");
    expect(h.calls).not.toContain("source.unlock");
    expect(lockedRequest).toBe(false);
  });

  test("re-reads conflicts for a mapping checkpoint with a GUID, then imports once", async () => {
    const h = harness("restart-mapping");
    seedJob(h, "mapping", { ghesImportId: GUID });

    const result = await h.run();

    expect(result.state).toBe("succeeded");
    expect(h.calls).toEqual([
      "ssh.connect@preparing",
      "ssh.mappingRecords@preparing",
      ...AFTER_ARCHIVE_READY.slice(4),
    ]);
  });

  test.each<[GhesImportJobPhase, string | null, string]>([
    ["importing", GUID, "Unresolved checkpoint for ambiguous ghe-migrator importing operation"],
    ["preparing", null, "The ghe-migrator prepare outcome was not recorded"],
  ])("still requires reconciliation for %s (GUID %s)", async (phase, guid, reason) => {
    const h = harness(`restart-${phase}`);
    seedJob(h, phase, { ghesImportId: guid });

    const result = await h.run();

    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toContain(reason);
    expect(h.calls).toEqual([]);
    expect(job(h)?.phase).toBe(phase);
  });

  test.each(["failed", "cancelled", "reconciliation_required"] as const)(
    "keeps a %s checkpoint with a GUID for manual inspection",
    async (phase) => {
      const h = harness(`restart-legacy-${phase}`);
      seedJob(h, phase, { ghesImportId: GUID });

      const result = await h.run();

      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: `GHES import ${GUID} reached ${phase}. Legacy GHES job ${GUID} has no reliable import phase; inspect the GUID on GHES. Do not submit another import.`,
      });
      expect(h.calls).toEqual([]);
      expect(job(h)).toMatchObject({ id: "saved-job", phase });
    },
  );
});

describe("GHES import retirement versus cancellation", () => {
  type Stage = "exporting" | "transferring" | "after-import";
  function interrupt(h: Harness, stage: Stage, controller: AbortController, reason?: unknown) {
    if (stage === "exporting") {
      h.worker.inspect = async (jobId) => {
        h.calls.push(`worker.inspect ${jobId}@${job(h)?.phase}`);
        return { jobId, state: "running" };
      };
      h.source.wait = async (_ms, signal) => {
        controller.abort(reason);
        signal?.throwIfAborted();
      };
    } else if (stage === "transferring") {
      h.ssh.uploadArchive = async () => {
        h.calls.push(`ssh.upload@${job(h)?.phase}`);
        controller.abort(reason);
        throw controller.signal.reason;
      };
    } else {
      h.ssh.import = async () => {
        h.calls.push(`ssh.import@${job(h)?.phase}`);
        controller.abort(reason);
        return EMPTY;
      };
    }
  }

  test.each<[Stage, GhesImportJobPhase, string]>([
    ["exporting", "exporting", "worker.inspect new-export@exporting"],
    ["transferring", "transferring", "ssh.upload@transferring"],
    ["after-import", "auditing", "ssh.import@importing"],
  ])(
    "retirement at %s leaves the checkpoint, exporter and source lock untouched",
    async (stage, phase, interruptedCall) => {
      const h = harness(`retire-${stage}`);
      withSourceUnlock(h);
      const controller = new AbortController();
      interrupt(h, stage, controller, new MigrationRetired());

      const result = await h.run(controller.signal);

      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason:
          "Server stopped while the migration was running; recovery resumes from the saved checkpoint",
      });
      expect(h.calls).toContain(interruptedCall);
      expect(
        h.calls.filter((call) => /worker\.cancel|source\.unlock|cleanup new/.test(call)),
      ).toEqual(stage === "exporting" ? [] : ["worker.cleanup new-export@archive_ready"]);
      expect(job(h)).toMatchObject({
        phase,
        exporterJobId: "new-export",
        failureReason: null,
      });
    },
  );

  test.each<[Stage, Migration["state"], GhesImportJobPhase, string, string[]]>([
    [
      "exporting",
      "cancelled",
      "cancelled",
      "GHES import reached exporting. Operation aborted",
      [
        "worker.cancel new-export@exporting",
        "worker.cleanup new-export@exporting",
        "source.unlock",
      ],
    ],
    [
      "transferring",
      "cancelled",
      "cancelled",
      "GHES import reached transferring. Operation aborted",
      ["worker.cleanup new-export@archive_ready", "source.unlock"],
    ],
    [
      "after-import",
      "reconciliation_required",
      "auditing",
      `GHES import ${GUID} reached auditing; check audit and unlock for that GUID before continuing.`,
      ["worker.cleanup new-export@archive_ready"],
    ],
  ])(
    "operator cancellation at %s settles %s",
    async (stage, state, phase, failureReason, sideEffects) => {
      const h = harness(`cancel-${stage}`);
      withSourceUnlock(h);
      const controller = new AbortController();
      interrupt(h, stage, controller);

      const result = await h.run(controller.signal);

      expect(result).toMatchObject({ state, failureReason });
      expect(
        h.calls.filter((call) => /worker\.cancel|source\.unlock|cleanup new/.test(call)),
      ).toEqual(sideEffects);
      expect(job(h)).toMatchObject({ phase, failureReason });
    },
  );

  test("an exporter that reports cancellation by itself fails the run", async () => {
    const h = harness("exporter-cancelled");
    h.worker.inspect = async (jobId) => ({
      jobId,
      state: "cancelled",
      failureReason: "Exporter job cancelled",
    });

    const result = await h.run();

    expect(result).toMatchObject({
      state: "failed",
      failureReason: "GHES import reached cancelled. Operation failed",
    });
    expect(job(h)).toMatchObject({ phase: "failed", failureReason: result.failureReason });
  });
});

describe("GHES import uncertain writes and reconciliation", () => {
  test.each<{
    step: keyof GhesImportClient;
    state: Migration["state"];
    phase: GhesImportJobPhase;
    reason: string;
  }>([
    {
      step: "connect",
      state: "failed",
      phase: "failed",
      reason: "GHES import reached archive_ready. Operation failed",
    },
    {
      step: "uploadArchive",
      state: "failed",
      phase: "failed",
      reason: "GHES import reached transferring. Operation failed",
    },
    {
      step: "prepare",
      state: "reconciliation_required",
      phase: "preparing",
      reason: "GHES import reached preparing. Operation failed",
    },
    {
      step: "conflicts",
      state: "reconciliation_required",
      phase: "mapping",
      reason: `GHES import ${GUID} reached mapping. Operation failed`,
    },
    {
      step: "mappingRecords",
      state: "failed",
      phase: "preparing",
      reason: `GHES import ${GUID} reached preparing. Operation failed`,
    },
    {
      step: "import",
      state: "reconciliation_required",
      phase: "importing",
      reason: `GHES import ${GUID} reached importing. Operation failed`,
    },
    {
      step: "auditFailures",
      state: "reconciliation_required",
      phase: "auditing",
      reason: `GHES import ${GUID} reached auditing; check audit and unlock for that GUID before continuing.`,
    },
    {
      step: "unlock",
      state: "reconciliation_required",
      phase: "unlocking",
      reason: `GHES import ${GUID} reached unlocking; check audit and unlock for that GUID before continuing.`,
    },
  ])("a lost $step response settles $state at $phase", async ({ step, state, phase, reason }) => {
    const h = harness(`lost-${step}`);
    Object.assign(h.ssh, {
      [step]: async () => {
        throw new Error("inert-private-detail");
      },
    });

    const result = await h.run();

    expect(result).toMatchObject({ state, failureReason: reason });
    expect(job(h)).toMatchObject({ phase, failureReason: reason });
    expect(JSON.stringify(job(h))).not.toContain("inert-private-detail");
  });

  test("a lost mapping write is kept for reconciliation and never replayed by recovery", async () => {
    const h = harness("lost-map");
    saveApprovedMapping({
      targetApiUrl: h.record.targetApiUrl,
      targetOrg: h.record.targetOrg,
      sourceKind: "ghe-migrator:gitlab:team",
      sourceIdentity: mappingKey("https://gitlab.example/api/v4", "admin"),
      targetLogin: "admin",
    });
    h.ssh.conflicts = async () => ({
      stdout:
        "model_name,source_url,target_url,recommended_action\nteam,https://gitlab.example/groups/admin,https://ghes.example/orgs/target/teams/admin,merge\n",
      stderr: "",
    });
    let maps = 0;
    h.ssh.map = async () => {
      maps++;
      throw new Error("inert-private-detail");
    };

    const first = await h.run();
    expect(first).toMatchObject({
      state: "reconciliation_required",
      failureReason: `GHES import ${GUID} reached mapping. Operation failed`,
    });
    expect(job(h)).toMatchObject({ phase: "mapping", ghesImportId: GUID });

    const recovered = await h.resume();
    expect(recovered.state).toBe("reconciliation_required");
    expect(recovered.failureReason).toContain("ambiguous ghe-migrator mapping");
    expect(maps).toBe(1);
  });

  test("a lost import response is never submitted again", async () => {
    const h = harness("lost-import-replay");
    let imports = 0;
    h.ssh.import = async () => {
      imports++;
      throw new Error("inert-private-detail");
    };

    for (const attempt of [() => h.run(), () => h.resume(), () => h.run()]) {
      expect((await attempt()).state).toBe("reconciliation_required");
      expect(job(h)).toMatchObject({ phase: "importing", ghesImportId: GUID });
    }
    expect(imports).toBe(1);
  });

  test("holds an audited import and its owned source lock across recovery", async () => {
    const database = join(scratch, "held.db");
    closeStore();
    initStore(database, [migrateStore]);
    const h = harness("verification", { holdForVerification: true });
    withSourceUnlock(h);
    expect((await h.run()).state).toBe("awaiting_verification");
    expect(job(h)).toMatchObject({
      phase: "awaiting_verification",
      ghesImportId: GUID,
      archivePath: h.archivePath,
      sourceWasArchived: false,
    });
    expect(existsSync(h.archivePath)).toBe(true);
    expect(isGhesSlotHeld()).toBe(false);
    expect(cancel(h.record.id)).toBe(false);
    expect(() => restart(h.record.id, {})).toThrow("awaiting_verification");
    expect(() => confirmRestart(h.record.id, "target/project")).toThrow("awaiting_verification");

    const calls = [...h.calls];
    closeStore();
    initStore(database, [migrateStore]);
    recoverInterruptedMigrations(getDb());
    expect(pruneTerminalMigrationHistory(getDb(), { nowMs: Date.now() + 200 * 86_400_000 })).toBe(
      0,
    );
    expect(getMigration(h.record.id)?.state).toBe("awaiting_verification");
    expect((await h.resume()).state).toBe("awaiting_verification");
    expect((await h.run()).state).toBe("awaiting_verification");
    expect(h.calls).toEqual(calls);
    expect(calls.some((call) => /ssh\.(unlock|removeArchive)|source\.unlock/.test(call))).toBe(
      false,
    );
  });

  test.each([
    "success",
    "lost direct",
    "lost runner",
    "changed target",
    "connect failure",
    "revoked approver",
  ] as const)("approved verification finalizes the exact checkpoint: %s", async (scenario) => {
    const database = join(scratch, "approved.db");
    closeStore();
    initStore(database, [migrateStore, authStore]);
    const h = harness("approved", { holdForVerification: true });
    withSourceUnlock(h);
    const config = h.source.getConfig("ghes", "");
    config.profile.id = h.record.targetProfileId;
    Object.assign(config, {
      sshHost: "ghes.example",
      sshPort: 122,
      sshHostFingerprint: "pinned",
      remoteDirectory: "/remote",
    });
    h.source.getConfig = () => config;
    expect((await h.run()).state).toBe("awaiting_verification");
    const { user } = await createUser({
      username: "approver",
      password: "fixture-password",
      role: "admin",
    });
    const saved = readVerification(h.record.id)!;
    expect(verificationReview(saved, false)).toMatchObject({
      status: "awaiting_verification",
      guid: GUID,
      token: null,
      approval: null,
    });
    expect(JSON.stringify(verificationReview(saved, true))).not.toContain(h.archivePath);

    const approve = () =>
      approveVerification(
        h.record.id,
        saved.token,
        user,
        () => config,
        () => true,
      );
    expect(
      approveVerification(
        h.record.id,
        "stale-token",
        user,
        () => config,
        () => true,
      ),
    ).toBe(false);
    expect(approve()).toBe(true);
    expect(approve()).toBe(false);
    expect(listAuditEvents()).toMatchObject([
      { action: "migration.verification.approved", actorUsername: user.username },
    ]);

    closeStore();
    initStore(database, [migrateStore, authStore]);
    expect(readVerification(h.record.id)?.approval?.actorUserId).toBe(user.id);
    const claims = claimNextGroupedImport()!;
    const lost = scenario.startsWith("lost");
    const state =
      scenario === "success"
        ? "succeeded"
        : lost
          ? "reconciliation_required"
          : "awaiting_verification";
    let unlocks = 0;
    const original = h.ssh.unlock;
    const connect = h.ssh.connect;
    h.ssh.connect = async (signal) => {
      if (scenario === "connect failure") throw new Error("Connection refused");
      await connect(signal);
      if (scenario === "changed target")
        h.source.getConfig = () => ({ ...config, sshHostFingerprint: "different" });
      if (scenario === "revoked approver")
        getDb().run("UPDATE app_users SET is_active = 0 WHERE id = ?", [user.id]);
    };
    h.ssh.unlock = async (guid) => {
      expect(guid).toBe(GUID);
      unlocks++;
      await original(guid);
      if (scenario === "lost direct") throw new Error("private transport error");
      return EMPTY;
    };
    const socket = process.env.GHES_RUNNER_SOCKET;
    const pair = process.env.GHES_RUNNER_PAIR_ID;
    const unix = join(scratch, "verification.sock");
    const server =
      scenario === "lost runner"
        ? Bun.serve({
            unix,
            async fetch(request) {
              expect(await request.json()).toMatchObject({
                action: "submit",
                operation: { command: "unlock", guid: GUID },
              });
              expect(readVerification(h.record.id)?.row.runner_binding).toEqual(expect.any(String));
              unlocks++;
              return Response.json({ error: "lost acknowledgement" }, { status: 503 });
            },
          })
        : null;
    if (server) {
      process.env.GHES_RUNNER_SOCKET = unix;
      process.env.GHES_RUNNER_PAIR_ID = crypto.randomUUID();
    }
    try {
      const result = await runExporterGhesMigration(
        {
          id: h.record.id,
          sourceProvider: "gitlab",
          claims,
          emit: () => {},
          verification: (settings, send, current) =>
            claimVerificationSend(h.record.id, claims, settings, () => true, send, current),
        },
        h.source,
      );
      expect(result.state).toBe(
        state === "awaiting_verification" ? "reconciliation_required" : state,
      );
      if (!lost) settleGroup(claims, result, true);
    } finally {
      for (const c of claims) activeMigrationRuns.finish(c.id, c.token);
      if (server) {
        await server.stop(true);
        if (socket === undefined) delete process.env.GHES_RUNNER_SOCKET;
        else process.env.GHES_RUNNER_SOCKET = socket;
        if (pair === undefined) delete process.env.GHES_RUNNER_PAIR_ID;
        else process.env.GHES_RUNNER_PAIR_ID = pair;
      }
    }

    closeStore();
    initStore(database, [migrateStore, authStore]);
    expect(getMigration(h.record.id)?.state).toBe(state);
    expect(claimNextGroupedImport()).toBeNull();
    if (lost) expect((await h.resume()).state).toBe("reconciliation_required");
    if (state === "awaiting_verification") {
      const held = readVerification(h.record.id)!;
      expect(held.proof).toEqual(saved.proof);
      expect(held.approval).toBeNull();
      expect(held.token).not.toBe(saved.token);
      expect(held.row.verification_unlock_claimed_at).toBeNull();
      expect(listAuditEvents()).toMatchObject([
        { action: "migration.verification.approved", actorUsername: user.username },
      ]);
      if (scenario === "connect failure") {
        expect(approve()).toBe(false);
        expect(
          approveVerification(
            h.record.id,
            held.token,
            { id: user.id, role: "admin" },
            () => config,
            () => true,
          ),
        ).toBe(true);
      }
    }
    expect(unlocks).toBe(scenario === "success" || lost ? 1 : 0);
    expect(h.calls.filter((call) => call.startsWith("ssh.import"))).toHaveLength(1);
    expect(h.calls.includes("source.unlock")).toBe(scenario === "success");
    expect(existsSync(h.archivePath)).toBe(scenario !== "success");
  });

  test.each(["slot_attempt", "ghes_import_id"])(
    "cannot hold a changed %s after readback",
    async (column) => {
      const h = harness("stale-verification", { holdForVerification: true });
      const read = h.source.readImportedRepository!;
      h.source.readImportedRepository = async (...args) => {
        getDb().run(
          `UPDATE ghes_import_jobs SET ${column} = 'another-attempt' WHERE migration_id = ?`,
          [h.record.id],
        );
        return read(...args);
      };
      expect((await h.run()).state).toBe("reconciliation_required");
      expect(job(h)?.phase).toBe("auditing");
      expect(h.calls.some((call) => /ssh\.(unlock|removeArchive)/.test(call))).toBe(false);
    },
  );

  test("an audit that reports failed records requires reconciliation at auditing", async () => {
    const h = harness("audit-failures", { holdForVerification: true });
    h.ssh.auditFailures = async () => ({
      stdout:
        "model_name,source_url,target_url,state\nuser,https://a,https://b,failed\nteam,https://c,https://d,failed\n",
      stderr: "",
    });

    const result = await h.run();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: `GHES import ${GUID} reached auditing; check audit and unlock for that GUID before continuing.`,
    });
    expect(h.calls).not.toContain("ssh.unlock@unlocking");
    expect(job(h)?.phase).toBe("auditing");
  });

  test("an unconfirmed remote archive removal does not undo success", async () => {
    const h = harness("remove-archive");
    h.ssh.removeArchive = async () => {
      throw new Error("inert-private-detail");
    };
    expect((await h.run()).state).toBe("succeeded");
    expect(job(h)?.phase).toBe("succeeded");
  });

  test("a saved loopback source fails before source validation or export", async () => {
    const h = harness("loopback-source");
    getDb()
      .prepare("UPDATE migrations SET source_api_url = ? WHERE id = ?")
      .run("https://127.0.0.1/api/v4", h.record.id);
    expect(await h.run()).toMatchObject({
      state: "failed",
      failureReason:
        "Use a hostname for the source URL, such as bitbucket.test mapped to 127.0.0.1 in /etc/hosts; exporters can't reach a loopback address.",
    });
    expect(
      h.calls.some(
        (call) => call.startsWith("worker.submit") || call.startsWith("source.assertSource"),
      ),
    ).toBe(false);
  });

  test("an unresolved exporter source reaches the operator before checking source lock state", async () => {
    const h = harness("unresolved-source");
    h.worker.resolveSourceHost = (url) =>
      exporterHostOverride(url, async () => {
        throw new Error("ENOTFOUND");
      });
    expect(await h.run()).toMatchObject({
      state: "failed",
      failureReason: "Can't resolve gitlab.example from the dashboard; check the source URL.",
    });
    expect(
      h.calls.some(
        (call) => call.startsWith("source.sourceWasLocked") || call.startsWith("worker.submit"),
      ),
    ).toBe(false);
  });

  test("an exporter ownership failure at submission requires reconciliation", async () => {
    const h = harness("ownership");
    h.worker.submit = async () => {
      throw new ExporterOwnershipError();
    };

    const result = await h.run();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason:
        "GHES import reached exporting. Exporter container ownership could not be confirmed",
    });
    expect(job(h)?.phase).toBe("reconciliation_required");
  });

  test("a changed target URL requires reconciliation before any remote call", async () => {
    const h = harness("target-changed");
    seedJob(h, "exporting", { archivePath: null, archiveSha256: null });
    h.source.getConfig = () =>
      ({ profile: { apiUrl: "https://other.example/api/v3", webUrl: "" } }) as never;

    const result = await h.resume();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason:
        "GHES import reached exporting. Configured GHES target URL changed after submission; the saved checkpoint is kept for review",
    });
    expect(h.calls).toEqual([]);
    // The exporter may still be running, so its phase is not rewritten.
    expect(job(h)).toMatchObject({ phase: "exporting", exporterJobId: "old-export" });
  });

  test("a source adapter diagnostic fails before any job exists", async () => {
    const h = harness("source-changed");
    h.source.assertSource = () => {
      throw new GhesImportDiagnostic("Configured GitLab source URL changed after submission");
    };

    const result = await h.run();

    expect(result).toMatchObject({
      state: "failed",
      failureReason:
        "GHES import reached initialization. Configured GitLab source URL changed after submission",
    });
    expect(h.calls).toEqual([]);
    expect(job(h)).toBeNull();
  });

  test("unlocks the source after a failed export", async () => {
    const h = harness("unlock-after-failure");
    withSourceUnlock(h);
    h.worker.inspect = async (jobId) => ({
      jobId,
      state: "failed",
      failureReason: "Exporter container exited unsuccessfully",
    });

    const result = await h.run();

    expect(result).toMatchObject({
      state: "failed",
      failureReason: "GitLab export failed: Exporter container exited unsuccessfully",
    });
    expect(h.calls.filter((call) => call.startsWith("source."))).toEqual([
      "source.sourceWasLocked",
      "source.unlock",
    ]);
  });

  test("an unconfirmed source unlock after a failure requires reconciliation", async () => {
    const h = harness("unlock-unconfirmed");
    withSourceUnlock(h, true);
    h.ssh.uploadArchive = async () => {
      throw new Error("inert-private-detail");
    };

    const result = await h.run();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "GitLab source unlock requires reconciliation",
    });
    expect(job(h)).toMatchObject({
      phase: "reconciliation_required",
      failureReason: "GitLab source unlock requires reconciliation",
    });
  });

  test("an unconfirmed source unlock after import keeps the GUID phase", async () => {
    const h = harness("unlock-unconfirmed-guid");
    withSourceUnlock(h, true);

    const result = await h.run();

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: `GitLab source unlock requires reconciliation for GHES import ${GUID} (succeeded)`,
    });
    expect(job(h)).toMatchObject({ phase: "succeeded", ghesImportId: GUID });
  });
});

describe("GHES import failure causes", () => {
  test("names a known cause instead of a generic failure", async () => {
    const h = harness("known-cause");
    h.ssh.connect = async () => {
      throw KnownFailure.providerStatus("GitHub Enterprise Server", 503);
    };

    const result = await h.run();

    const failureReason =
      "GHES import reached archive_ready: GitHub Enterprise Server responded with HTTP 503";
    expect(result).toMatchObject({ state: "failed", failureReason });
    expect(job(h)).toMatchObject({ phase: "failed", failureReason });
  });

  test("keeps an unclassified failure generic", async () => {
    const h = harness("unknown-cause");
    h.ssh.connect = async () => {
      throw Object.assign(new Error("Authorization: Bearer inert-placeholder"), { code: "X" });
    };

    const result = await h.run();

    expect(result.failureReason).toBe("GHES import reached archive_ready. Operation failed");
  });

  test.each(["prepare", "import", "auditFailures"] as const)(
    "settles a checkpoint that disappears after %s as an unclassified failure",
    async (step) => {
      const h = harness(`vanished-${step}`);
      withSourceUnlock(h);
      const original = h.ssh[step];
      Object.assign(h.ssh, {
        [step]: async (...args: unknown[]) => {
          const value = await (original as (...a: unknown[]) => Promise<unknown>)(...args);
          deleteGhesImportJob(job(h)?.id ?? "");
          return value;
        },
      });

      const result = await h.run();

      expect(result).toMatchObject({
        state: "failed",
        failureReason: "GHES import reached initialization. Operation failed (TypeError)",
      });
      expect(job(h)).toBeNull();
      expect(h.calls.at(-1)).toBe("source.unlock");
    },
  );
});

describe("GHES import entry guards", () => {
  test("run rejects a mismatched provider, a missing ID and a non-GHES migration", async () => {
    const h = harness("guards");
    await expect(
      runExporterGhesMigration(
        { id: h.record.id, sourceProvider: "bitbucket-server", emit: () => {} },
        h.source,
      ),
    ).rejects.toThrow("GitLab GHES executor requires sourceProvider 'gitlab'");
    await expect(
      runExporterGhesMigration({ sourceProvider: "gitlab", emit: () => {} }, h.source),
    ).rejects.toThrow("GitLab GHES executor requires a persisted migration ID");
    await expect(
      runExporterGhesMigration(
        { id: "absent", sourceProvider: "gitlab", emit: () => {} },
        h.source,
      ),
    ).rejects.toThrow("Persisted GitLab GHES migration was not found");
    expect(h.calls).toEqual([]);
  });

  test("resume rejects a migration from another route", () => {
    const h = harness("resume-guard");
    expect(() =>
      resumeExporterGhesMigration(
        { ...h.record, targetPlatform: "ghec" },
        () => {},
        undefined,
        h.source,
      ),
    ).toThrow("Only GitLab-to-GHES migrations can use this recovery path");
  });
});

test("an archive preflight refusal keeps the approved reason and does not unlock the source", async () => {
  const h = harness("capacity-refusal");
  withSourceUnlock(h);
  h.worker.prepare = async () => {
    throw KnownFailure.exportSizeUnknown("group/project");
  };
  const result = await h.run();
  expect(result.state).toBe("failed");
  expect(result.failureReason).toBe(
    "group/project hasn't been profiled, so its export size is unknown. Profile it, then restart.",
  );
  expect(job(h)?.sourceWasArchived).toBeNull();
  expect(h.calls).not.toContain("source.unlock");
  expect(h.calls.some((call) => call.startsWith("ssh."))).toBe(false);
  // An operator locks the source while the dashboard waits for a new profile.
  h.source.sourceWasLocked = async () => true;
  delete h.worker.prepare;
  expect((await h.run()).state).toBe("succeeded");
  expect(job(h)?.sourceWasArchived).toBe(true);
  expect(h.calls).not.toContain("source.unlock");
});

test.each([false, true])(
  "restart preserves archived-before-export=%s through a refusal and interrupted preflight",
  async (sourceWasArchived) => {
    const h = harness("preflight-retry");
    withSourceUnlock(h);
    seedJob(h, "reconciliation_required", { sourceWasArchived });
    // GitLab now reports locked in both cases. Only the saved observation distinguishes ownership.
    h.source.sourceWasLocked = async () => {
      h.calls.push("source.sourceWasLocked");
      return true;
    };
    h.worker.prepare = async () => {
      throw KnownFailure.exportSizeUnknown("group/project");
    };
    expect((await h.run()).state).toBe("failed");
    expect(job(h)?.sourceWasArchived).toBe(sourceWasArchived);

    const shutdown = new AbortController();
    h.worker.prepare = async () => {
      shutdown.abort(new MigrationRetired());
      throw shutdown.signal.reason;
    };
    expect((await h.run(shutdown.signal)).state).toBe("reconciliation_required");
    expect(job(h)).toMatchObject({ phase: "pending", sourceWasArchived });
    delete h.worker.prepare;
    expect((await h.resume()).state).toBe("succeeded");
    expect(h.calls).not.toContain("source.sourceWasLocked");
    expect(h.calls.filter((call) => call === "source.unlock")).toHaveLength(
      sourceWasArchived ? 0 : 1,
    );
  },
);

test("a confirmed release on failure cannot authorize unlocking a later operator lock", async () => {
  const h = harness("released-before-retry");
  withSourceUnlock(h);
  const inspect = h.worker.inspect;
  h.worker.inspect = async () => {
    throw new Error("fixture failure");
  };
  expect((await h.run()).state).toBe("failed");
  expect(h.calls).toContain("source.unlock");
  h.calls.length = 0;
  h.source.sourceWasLocked = async () => true;
  h.worker.inspect = inspect;
  expect((await h.run()).state).toBe("succeeded");
  expect(h.calls).not.toContain("source.unlock");
});

const uploadedArchiveUnreadable = `GHES import ${GUID} reached preparing. group/project's archive was sent to ghes.example, but its visibility can't be confirmed because the local copy can't be read. The import was stopped before it ran, so nothing was imported. Ask an administrator to discard this migration, then start a new one.`;

test.each([
  ["transferring", "corrupt"],
  ["preparing", "corrupt"],
  ["preparing", "missing"],
  ["preparing", "public"],
  ["preparing", "unknown visibility"],
] as const)(
  "keeps saved %s appliance work for review when the archive is %s",
  async (phase, archive) => {
    const h = harness("saved-visibility");
    const guid = phase === "preparing" ? GUID : null;
    withSourceUnlock(h);
    seedJob(h, phase, { ghesImportId: guid, sourceWasArchived: false });
    if (archive === "missing") rmSync(h.archivePath);
    else if (archive === "corrupt") writeFileSync(h.archivePath, "unreadable");
    else
      await Bun.write(
        h.archivePath,
        Bun.gzipSync(
          await new Bun.Archive({
            "repositories_1.json": JSON.stringify([archive === "public" ? { private: false } : {}]),
          }).bytes(),
        ),
      );
    const refusal = await h.resume();
    expect(refusal.state).toBe("reconciliation_required");
    if (guid && (archive === "missing" || archive === "corrupt"))
      expect(refusal.failureReason).toBe(uploadedArchiveUnreadable);
    else expect(refusal.failureReason).toContain("Inspect the archive on GHES before continuing.");
    expect(job(h)).toMatchObject({ phase, ghesImportId: guid, sourceWasArchived: false });
    expect(h.calls).toEqual([]);

    // Confirmation and the restart transaction keep this job. The executor
    // rechecks the saved archive without re-exporting.
    updateMigrationState(h.record.id, refusal.state);
    expect(confirmRestart(h.record.id, "target/project").state).toBe("failed");
    expect(resetMigration(h.record.id, "pending", "env-pat", "{}")).toBe(true);
    const restarted = await h.run();
    expect(restarted.state).toBe("reconciliation_required");
    expect(restarted.failureReason).toBe(refusal.failureReason);
    expect(job(h)).toMatchObject({ id: "saved-job", phase, ghesImportId: guid });
    expect(h.calls).toEqual([]);
  },
);

test("Public still requires a readable visibility and leaves an operator-owned source lock alone", async () => {
  const h = harness("malformed-public", { targetRepoVisibility: "public" });
  withSourceUnlock(h);
  seedJob(h, "archive_ready", { sourceWasArchived: true });
  await Bun.write(
    h.archivePath,
    Bun.gzipSync(
      await new Bun.Archive({
        "repositories_1.json": '[{"private":false},{"private":"false"}]',
      }).bytes(),
    ),
  );
  const result = await h.resume();
  expect(result.state).toBe("failed");
  expect(result.failureReason).toBe(
    "group/project's export doesn't show the repository's visibility, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it.",
  );
  expect(h.calls).toEqual(["worker.cleanup old-export@archive_ready"]);
  expect(job(h)?.sourceWasArchived).toBe(true);
});

test.each([
  ["archive_ready", false, "short"],
  ["archive_ready", true, "offline"],
  ["transferring", false, "short"],
  ["transferring", false, "offline"],
] as const)(
  "refuses upload at %s with prior source lock %s and %s capacity",
  async (phase, sourceWasArchived, capacity) => {
    const h = harness("capacity-refusal");
    withSourceUnlock(h);
    seedJob(h, phase, { sourceWasArchived });
    h.ssh.availableUploadBytes = async () => {
      if (capacity === "offline") throw new Error("private SSH diagnostic");
      return Math.ceil(privateArchive.length * 2.5) - 1;
    };
    const refusal = await h.resume();
    const saved = phase === "transferring";
    expect(refusal.state).toBe(saved ? "reconciliation_required" : "failed");
    expect(refusal.failureReason).toBe(
      capacity === "short"
        ? "Not enough space on ghes.example to import group/project. It needs about 0.1 GB free and 0.0 GB is available. Free up space on the appliance, then restart."
        : "Could not verify free space on ghes.example to import group/project. Check the appliance upload directory, then restart.",
    );
    expect(h.calls.filter((call) => call.startsWith("ssh."))).toEqual([
      `ssh.connect@${phase}`,
      `ssh.disconnect@${saved ? phase : "failed"}`,
    ]);
    expect(h.calls.includes("source.unlock")).toBe(!saved && !sourceWasArchived);
    expect(job(h)).toMatchObject({
      phase: saved ? phase : "failed",
      sourceWasArchived: saved || sourceWasArchived ? sourceWasArchived : null,
    });
  },
);

test.each(["archive_ready", "transferring", "preparing"] as const)(
  "checks exact capacity only for a new upload from %s",
  async (phase) => {
    const h = harness("capacity-boundary");
    const prepared = phase === "preparing";
    seedJob(h, phase, { ghesImportId: prepared ? GUID : null });
    let probes = 0;
    h.ssh.availableUploadBytes = async () => {
      probes++;
      return Math.ceil(privateArchive.length * 2.5);
    };
    expect((await h.resume()).state).toBe("succeeded");
    expect(probes).toBe(prepared ? 0 : 1);
    expect(h.calls.includes("ssh.upload@transferring")).toBe(!prepared);
  },
);

test.each([
  "gitlab-user-namespace",
  "bitbucket-personal",
  "gitlab-subgroup",
  "gitlab-group",
  "bitbucket-project",
])("checks archive ownership before appliance contact with %s records", async (fixture) => {
  const { records } = await Bun.file(`tests/fixtures/ghes-ownership/${fixture}.json`).json();
  const repo = records.repositories[0];
  const bitbucket = fixture.startsWith("bitbucket");
  const h = harness(fixture, {}, repo.name, bitbucket ? "bitbucket-server" : "gitlab");
  h.ssh.mappingRecords = async () => ({
    stdout: `model_name,source_url,target_url,state\nrepository,${repo.url},,exported\n`,
    stderr: "",
  });
  let mapping = "";
  h.ssh.map = async (_guid, csv) => {
    mapping = csv;
    return EMPTY;
  };
  await Bun.write(
    h.archivePath,
    Bun.gzipSync(
      await new Bun.Archive({
        "repositories_1.json": JSON.stringify([repo]),
        "organizations_1.json": JSON.stringify(records.organizations),
      }).bytes(),
    ),
  );
  seedJob(h, "archive_ready");
  const result = await h.resume();
  if (records.organizations.length) {
    expect(result.state).toBe("succeeded");
    expect(mapping).toContain(`organization,${repo.owner},https://ghes.example/target,map`);
    expect(mapping).toContain(`repository,${repo.url},https://ghes.example/target/project,rename`);
  } else {
    expect(result.failureReason).toContain(
      `belongs to a personal namespace, and GHES imports need a repository owned by a ${bitbucket ? "Bitbucket project" : "GitLab group"}.`,
    );
    expect(h.calls).not.toContain("ssh.connect@archive_ready");
  }
});

test.each(["auditing", "unlocking"] as const)(
  "recovery holds both locks after an import with approved teams interrupted at %s",
  async (phase) => {
    const h = harness("team-audit-interrupted");
    withSourceUnlock(h);
    seedJob(h, phase, {
      ghesImportId: GUID,
      sourceWasArchived: false,
      requiresIdentityAudit: true,
    });
    const result = await h.resume();
    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toContain("original import checks are unavailable");
    expect(job(h)).toMatchObject({ phase, ghesImportId: GUID, sourceWasArchived: false });
    expect(h.calls).not.toContain("ssh.unlock@unlocking");
    expect(h.calls).not.toContain("source.unlock");
  },
);

test.each(["auditing", "unlocking"] as const)(
  "keeps the %s checkpoint and target lock when owner readback disagrees",
  async (phase) => {
    const h = harness("wrong-owner");
    seedJob(h, phase, { ghesImportId: GUID });
    h.source.readImportedRepository = async () => ({
      owner: "alice",
      name: "project",
      type: "User",
    });
    const result = await h.resume();
    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toBe(
      "group/project was imported to alice instead of target and stays locked. Ask an administrator to check the import on ghes.example before continuing.",
    );
    expect(job(h)).toMatchObject({ phase, ghesImportId: GUID });
    expect(h.calls.some((call) => call.startsWith("ssh.unlock"))).toBe(false);
  },
);

test.each(["unrelated organization", "extra repository", "wrong repository"])(
  "rejects %s before upload",
  async (scenario) => {
    const h = harness("mismatch");
    const repo = {
      private: true,
      name: "project",
      url: "https://gitlab.example/group/project",
      owner: "https://gitlab.example/group",
    };
    if (scenario === "wrong repository") {
      repo.name = "other";
      repo.url += "-other";
    }
    await Bun.write(
      h.archivePath,
      Bun.gzipSync(
        await new Bun.Archive({
          "repositories_1.json": JSON.stringify(
            scenario === "extra repository" ? [repo, repo] : [repo],
          ),
          "organizations_1.json": JSON.stringify([
            {
              url:
                scenario === "unrelated organization" ? "https://gitlab.example/other" : repo.owner,
            },
          ]),
        }).bytes(),
      ),
    );
    seedJob(h, "archive_ready");
    expect(await h.resume()).toMatchObject({
      state: "failed",
      failureReason:
        "group/project's export doesn't show which organization owns it, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it.",
    });
    expect(h.calls).not.toContain("ssh.connect@archive_ready");
  },
);

test.each(["unrelated URL", "pending rename", "404"])(
  "keeps the GUID and lock on %s after import",
  async (scenario) => {
    const h = harness("unconfirmed", {}, "source-project");
    seedJob(h, "auditing", { ghesImportId: GUID });
    if (scenario === "404")
      h.source.readImportedRepository = async () => {
        throw new Error("untrusted response");
      };
    else
      h.ssh.repositoryAudit = async () => ({
        ...importedRepository,
        stdout: importedRepository.stdout.replace(
          scenario === "pending rename" ? ",renamed" : "/target/project",
          scenario === "pending rename" ? ",rename" : "/personal/project",
        ),
      });
    const result = await h.resume();
    expect(result.state).toBe("reconciliation_required");
    expect(result.failureReason).toBe(
      scenario === "unrelated URL"
        ? "group/source-project was imported to personal instead of target and stays locked. Ask an administrator to check the import on ghes.example before continuing."
        : "group/source-project was imported, but ghes.example didn't confirm it as target/project, so it stays locked. Ask an administrator to check the import on ghes.example before continuing.",
    );
    expect(job(h)).toMatchObject({ phase: "auditing", ghesImportId: GUID });
    expect(h.calls.some((call) => call.startsWith("ssh.unlock"))).toBe(false);
  },
);

test("stops before mapping or importing when the prepared owner differs from the local archive", async () => {
  const h = harness("different-owner");
  seedJob(h, "preparing", { ghesImportId: GUID });
  h.ssh.mappingRecords = async () => ({
    stdout:
      "model_name,source_url,target_url,state\norganization,https://gitlab.example/other,,exported\n",
    stderr: "",
  });
  expect((await h.resume()).state).toBe("failed");
  expect(
    h.calls.some((call) => call.startsWith("ssh.map@") || call.startsWith("ssh.import@")),
  ).toBe(false);
  expect(job(h)).toMatchObject({ phase: "preparing", ghesImportId: GUID });
});

test.each(["fresh", "expired recovery"])(
  "%s passes caller cancellation into the completed export scan",
  async (mode) => {
    const h = harness("export-scan");
    const caller = new AbortController();
    const inspect = h.worker.inspect;
    h.worker.inspect = async (jobId, migrationId, pollSignal, beginArchiveScan) => {
      expect(pollSignal).toBeDefined();
      expect(pollSignal).not.toBe(caller.signal);
      expect(beginArchiveScan?.()).toBe(caller.signal);
      expect(job(h)?.phase).toBe("exporting");
      return inspect(jobId, migrationId);
    };
    if (mode === "expired recovery") {
      seedJob(h, "exporting", {
        createdAt: new Date(0).toISOString(),
        archivePath: null,
        archiveSha256: null,
      });
    }
    const result = await (mode === "fresh" ? h.run : h.resume)(caller.signal);
    expect(result.state).toBe("succeeded");
    expect(h.calls).toContain("ssh.upload@transferring");
  },
);
