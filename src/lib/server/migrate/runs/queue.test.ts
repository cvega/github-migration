import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateMigrationRequest, Migration, MigrationState } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { saveTargetVisibility } from "$lib/server/core/target-visibility";
import { getRestartableBatchCount } from "../database/batches";
import {
  enqueueDestinationCounts,
  nextDestinationCounts,
  pauseDestinationCounts,
} from "../database/destination-counts";
import { getEvents, insertEvent } from "../database/events";
import { groupedArchiveFailures, saveGroupedImportPlan } from "../database/grouped-imports";
import { getGhesImportJobByMigrationId, insertGhesImportJob } from "../database/import-jobs";
import {
  getMigration,
  getNextQueuedMigration,
  isBatchAdmissionBlocked,
  isGhesSlotHeld,
  updateMigrationState,
} from "../database/migrations";
import { insertSavedMigration as insertMigration } from "../database/saved-destination.fixture";
import { migrateStore } from "../database/schema";
import { getMigrationStats } from "../database/stats";
import { getRegisteredMigrationExecutor } from "../executors/registry";
import type { GhesImportJobPhase } from "../ghes/job";
import { cancel, cancelBatch, confirmRestart, restart, restartBatch, start } from "../manager";
import { activeMigrationRuns } from "./active";
import { createDestinationCountWorker } from "./destination-counts";
import { subscribeToGlobalMigrationEvents, subscribeToMigrationEvents } from "./events";
import { createMigrationRunFinisher } from "./finish";
import { launchGroupedImport, settleGroup } from "./grouped-dispatch";
import {
  claimNextGroupedImport,
  drainMigrationQueue,
  getCapacityUsage,
  MAX_CONCURRENT_MIGRATIONS,
  recordExistingGhesQueueHold,
  setGroupedMemberPolicy,
  shouldQueueMigration,
} from "./queue";
import { recoverMigrationRuns } from "./recovery";
import { recoverInterruptedMigrations } from "./startup-recovery";

const savedTarget = { id: process.env.GHES_TARGET_ID, url: process.env.GHES_TARGET_URL };
beforeEach(() => {
  process.env.GHES_TARGET_ID = "enterprise";
  process.env.GHES_TARGET_URL = "https://enterprise.example/api/v3";
  initStore(":memory:", [authStore, migrateStore]);
  getDb().run(
    "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','acme-cloud'), ('enterprise','https://enterprise.example/api/v3','acme-cloud')",
  );
});
afterEach(() => {
  if (savedTarget.id === undefined) delete process.env.GHES_TARGET_ID;
  else process.env.GHES_TARGET_ID = savedTarget.id;
  if (savedTarget.url === undefined) delete process.env.GHES_TARGET_URL;
  else process.env.GHES_TARGET_URL = savedTarget.url;
});
afterEach(closeStore);

function request(sourceRepo: string): CreateMigrationRequest {
  return { sourceRepo, targetOrg: "acme-cloud" };
}

function migration(id: string, state: MigrationState): Migration {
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
    sourceRepo: id,
    targetOrg: "acme-cloud",
    targetRepo: id,
    state,
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: `2026-08-18T12:00:${id.padStart(2, "0")}.000Z`,
    completedAt: null,
    elapsedSeconds: null,
    authMode: null,
    requestOptions: null,
  };
}

const enterprise = (id: string, batchId: string | null, state: MigrationState): Migration => ({
  ...migration(id, state),
  batchId,
  sourceProvider: "bitbucket-server",
  targetPlatform: "ghes",
  targetProfileId: "enterprise",
  targetApiUrl: "https://enterprise.example/api/v3",
});

function seedJob(migration: Migration, phase: GhesImportJobPhase, guid: string | null) {
  insertGhesImportJob({
    id: "job",
    migrationId: migration.id,
    phase,
    exporterJobId: "export",
    archivePath: null,
    archiveSha256: null,
    ghesImportId: guid,
    sourceWasArchived: true,
    failureReason: null,
    createdAt: migration.startedAt,
    updatedAt: migration.startedAt,
  });
}

describe("migration queue", () => {
  test.each(["missing", "changed"])(
    "rejects a %s GHES target before changing the saved attempt",
    (mode) => {
      const record = enterprise("01", "batch", "failed");
      insertMigration(record);
      if (mode === "missing") delete process.env.GHES_TARGET_URL;
      else process.env.GHES_TARGET_URL = "https://other.example/api/v3";
      const previous = getMigration(record.id);
      expect(() => restart(record.id, {})).toThrow("saved GHES target");
      expect(restartBatch("batch", {})).toMatchObject({
        restarted: 0,
        errors: [{ id: record.id, error: expect.stringContaining("saved GHES target") }],
      });
      expect(getMigration(record.id)).toEqual(previous);
      expect(getEvents(record.id)).toEqual([]);
    },
  );
  test("releases a legacy failed import's batch after exact attestation", async () => {
    const blocker = enterprise("01", "batch", "failed");
    insertMigration(blocker);
    seedJob(blocker, "failed", "saved-guid");
    const checkpoint = getGhesImportJobByMigrationId(blocker.id);
    const sibling = enterprise("02", "batch", "queued");
    insertMigration(sibling);
    activeMigrationRuns.enqueue(sibling.id, request("acme/02"));
    using run = spyOn(getRegisteredMigrationExecutor(sibling), "run").mockImplementation(
      async ({ id }) => ({ ...getMigration(id!)!, state: "succeeded" }),
    );
    try {
      expect(() => confirmRestart(blocker.id, "acme-cloud/wrong")).toThrow("exactly match");
      expect(getEvents(blocker.id)).toEqual([]);
      drainMigrationQueue(() => {
        throw new Error("Premature launch");
      });
      expect(getMigration(sibling.id)?.state).toBe("queued");
      expect(confirmRestart(blocker.id, "acme-cloud/01").state).toBe("failed");
      await Bun.sleep(0);
      expect(getMigration(sibling.id)?.state).toBe("succeeded");
      expect(run).toHaveBeenCalledTimes(1);
      expect(getEvents(blocker.id).at(-1)?.payload).toMatchObject({ confirmedInactive: true });
      expect(() => confirmRestart(blocker.id, "acme-cloud/01")).toThrow("Cannot confirm");
      expect(() => restart(blocker.id, {})).toThrow("import outcome");
      expect(restartBatch("batch", {})).toEqual({ restarted: 0, errors: [] });
      expect(getGhesImportJobByMigrationId(blocker.id)).toEqual(checkpoint);
    } finally {
      activeMigrationRuns.dropQueued(sibling.id);
    }
  });

  test("keeps an ordinary failed GHES migration ineligible for attestation", () => {
    const failed = enterprise("01", "batch", "failed");
    insertMigration(failed);
    seedJob(failed, "failed", null);
    expect(() => confirmRestart(failed.id, "acme-cloud/01")).toThrow("Cannot confirm");
    expect(getEvents(failed.id)).toEqual([]);
    expect(shouldQueueMigration(enterprise("02", "batch", "pending"))).toBe(true);
  });

  test("requires structured confirmation within the reviewed attempt", () => {
    const blocker = enterprise("01", "batch", "failed");
    insertMigration(blocker);
    seedJob(blocker, "importing", "saved-guid");
    const sibling = enterprise("02", "batch", "pending");
    insertEvent({
      migrationId: blocker.id,
      eventType: "step",
      phase: null,
      payload: {
        message:
          "Manual review submitted: remote migration reported inactive; migration is now eligible for restart.",
      },
      createdAt: blocker.startedAt,
    });
    expect(shouldQueueMigration(sibling)).toBe(true);
    insertEvent({
      migrationId: blocker.id,
      eventType: "step",
      phase: null,
      payload: { message: "Reviewed", confirmedInactive: true },
      createdAt: blocker.startedAt,
    });
    expect(shouldQueueMigration(sibling)).toBe(false);
    insertEvent({
      migrationId: blocker.id,
      eventType: "restart",
      phase: null,
      payload: { message: "Restart", previousState: "failed" },
      createdAt: blocker.startedAt,
    });
    expect(shouldQueueMigration(sibling)).toBe(true);
    expect(() => restart(blocker.id, {})).toThrow("import outcome");
  });

  test("releases confirmed manual-only batch siblings and records the hold on previously queued work", async () => {
    const blocker = enterprise("01", "batch", "running");
    insertMigration(blocker);
    seedJob(blocker, "importing", "saved-guid");
    const sibling = enterprise("02", "batch", "queued");
    insertMigration(sibling);
    activeMigrationRuns.enqueue(sibling.id, request("acme/02"));
    const registration = activeMigrationRuns.claim(blocker.id)!;
    const run = spyOn(getRegisteredMigrationExecutor(blocker), "run").mockImplementation(
      async ({ id }) => ({ ...getMigration(id!)!, state: "succeeded" }),
    );
    const drain = () =>
      drainMigrationQueue(() => {
        throw new Error("Premature launch");
      });
    try {
      createMigrationRunFinisher(drain).settleResult(blocker.id, registration.token, {
        ...blocker,
        state: "reconciliation_required",
      });
      expect(getEvents(sibling.id)).toHaveLength(1);
      recordExistingGhesQueueHold(blocker.id);
      recordExistingGhesQueueHold();
      drain();
      expect(getMigration(sibling.id)?.state).toBe("queued");
      expect(getEvents(sibling.id)).toHaveLength(1);
      confirmRestart(blocker.id, "acme-cloud/01");
      await Bun.sleep(0);
      expect(getRestartableBatchCount("batch")).toBe(0);
      expect(restartBatch("batch", {})).toEqual({ restarted: 0, errors: [] });
      expect(getMigration(sibling.id)?.state).toBe("succeeded");
      expect(run).toHaveBeenCalledTimes(1);
      expect(
        getEvents(sibling.id).filter(
          (e) => e.eventType === "step" && e.payload.message.includes("administrator review"),
        ),
      ).toHaveLength(2);
      expect(shouldQueueMigration(enterprise("03", "batch", "pending"))).toBe(false);
      expect(() => restart(blocker.id, {})).toThrow("import outcome");
    } finally {
      run.mockRestore();
      activeMigrationRuns.dropQueued(sibling.id);
    }
  });

  test("gives a queued restart priority only for an explicit failed attempt", () => {
    const queued = enterprise("later", "batch", "queued");
    insertMigration(queued);
    const sibling = enterprise("earlier", "batch", "pending");
    for (const previousState of [undefined, "cancelled", "failed"] as const) {
      getDb().run(
        "INSERT INTO events (migration_id, event_type, payload, created_at) VALUES (?, 'restart', ?, ?)",
        [queued.id, JSON.stringify({ message: "Restart", previousState }), queued.startedAt],
      );
      expect(shouldQueueMigration(sibling)).toBe(previousState === "failed");
    }
  });

  test.each(["failed", "reconciliation_required"] as const)(
    "holds siblings after %s without blocking unrelated work or losing a queued restart",
    (state) => {
      const blocker = enterprise("01", "held", state);
      const sibling = { ...enterprise("02", "held", "queued"), startedAt: "2000-01-01T00:00:00Z" };
      insertMigration(blocker);
      expect(shouldQueueMigration(sibling)).toBe(true);
      insertMigration(sibling);
      insertMigration(enterprise("06", "held", "queued"));
      insertMigration(enterprise("03", "other", "queued"));
      insertMigration({ ...migration("04", "queued"), batchId: "held" });
      const launched: string[] = [];
      const drain = () =>
        drainMigrationQueue((id) => {
          launched.push(id);
          return true;
        });
      for (const id of ["02", "03", "04", "06"])
        activeMigrationRuns.enqueue(id, request(`acme/${id}`));
      try {
        drain();
        expect(launched).toEqual(["03", "04"]);
        expect(cancel("06")).toBe(true);
        expect(getMigration("06")?.state).toBe("cancelled");
        expect(getMigration("02")?.state).toBe("queued");
        if (state === "reconciliation_required") confirmRestart("01", "acme-cloud/01");
        expect(restart("01", {}).state).toBe("queued");
        updateMigrationState("03", "succeeded");
        expect(shouldQueueMigration(sibling)).toBe(true);
        const secondBlocker = enterprise("07", "held", "failed");
        insertMigration(secondBlocker);
        drain();
        expect(getMigration("01")?.state).toBe("queued");
        expect(shouldQueueMigration(secondBlocker)).toBe(false);
        // Model the second blocker's successful retry without calling an executor.
        updateMigrationState("07", "pending");
        updateMigrationState("07", "succeeded");
        drain();
        expect(launched).toEqual(["03", "04", "01"]);
        // The appliance becomes available to another batch after a failed retry.
        insertMigration(enterprise("05", "other", "queued"));
        activeMigrationRuns.enqueue("05", request("acme/05"));
        updateMigrationState("01", "failed");
        drain();
        expect(launched.at(-1)).toBe("05");
        expect(getMigration("02")?.state).toBe("queued");
        expect(restart("01", {}).state).toBe("queued");
        updateMigrationState("05", "succeeded");
        drain();
        expect(launched.at(-1)).toBe("01");
        updateMigrationState("01", "succeeded");
        drain();
        expect(launched).toEqual(["03", "04", "01", "05", "01", "02"]);
      } finally {
        for (const id of ["01", "02", "03", "04", "05", "06"]) activeMigrationRuns.dropQueued(id);
      }
    },
  );

  test.each(["preparing", "mapping", "importing", "auditing", "unlocking"] as const)(
    "blocks GHES starts, restarts and other batches until confirmation at %s",
    async (phase) => {
      const blocker = enterprise("01", "held", "reconciliation_required");
      insertMigration(blocker);
      seedJob(blocker, phase, phase === "preparing" ? null : "saved-guid");
      insertMigration(enterprise("02", "other", "queued"));
      activeMigrationRuns.enqueue("02", request("acme/02"));
      insertMigration(enterprise("03", null, "failed"));
      const env = { ...process.env };
      process.env.GHES_TARGET_ID = "enterprise";
      process.env.GHES_TARGET_URL = blocker.targetApiUrl;
      const executor = getRegisteredMigrationExecutor(blocker);
      using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
        ...getMigration(id!)!,
        state: "succeeded",
      }));
      try {
        const started = start({
          ...request("acme/new"),
          sourceApiUrl: "https://bb.example",
          sourceProvider: "bitbucket-server",
          targetProfileId: "enterprise",
        });
        expect(started.state).toBe("queued");
        expect(restart("03", {}).state).toBe("queued");
        insertMigration(migration("04", "queued"));
        activeMigrationRuns.enqueue("04", request("acme/04"));
        const launched: string[] = [];
        drainMigrationQueue((id) => {
          launched.push(id);
          return true;
        });
        expect(launched).toEqual(["04"]);
        expect(() => restart("01", {})).toThrow("reconciliation_required");
        confirmRestart("01", "acme-cloud/01");
        await Bun.sleep(0);
        if (phase === "importing") {
          expect(() => restart("01", {})).toThrow("import outcome");
          expect(getMigration("01")?.state).toBe("failed");
          expect(getGhesImportJobByMigrationId("01")).toMatchObject({
            phase,
            ghesImportId: "saved-guid",
          });
          expect(shouldQueueMigration(enterprise("09", null, "pending"))).toBe(false);
        }
        expect(run).toHaveBeenCalledTimes(3);
        expect(
          getEvents(started.id).filter(
            (e) => e.eventType === "step" && e.payload.message.includes("administrator review"),
          ),
        ).toHaveLength(2);
        for (const id of ["02", "03", started.id])
          expect(getMigration(id)?.state).toBe("succeeded");
      } finally {
        for (const key of ["GHES_TARGET_ID", "GHES_TARGET_URL"]) {
          if (env[key] === undefined) delete process.env[key];
          else process.env[key] = env[key];
        }
      }
    },
  );

  test.each(["preparing", "reconciliation_required"] as const)(
    "allows unrelated GHES work with a nonblocking %s job",
    (phase) => {
      const blocker = enterprise("01", "held", "reconciliation_required");
      insertMigration(blocker);
      seedJob(blocker, phase, phase === "preparing" ? "saved-guid" : null);
      for (const executorPhase of ["exporting", "preparing"])
        insertEvent({
          migrationId: blocker.id,
          eventType: "step",
          phase: null,
          createdAt: blocker.startedAt,
          payload: { message: executorPhase, executorPhase },
        });
      expect(shouldQueueMigration(enterprise("02", null, "pending"))).toBe(false);
      expect(shouldQueueMigration(enterprise("03", "held", "pending"))).toBe(true);
    },
  );

  test.each(["https://gitlab.com/api/v4", "https://gitlab.example.invalid/api/v4"])(
    "releases the appliance hold of a GitLab import at %s without discarding its GUID",
    async (sourceApiUrl) => {
      const blocker: Migration = {
        ...enterprise("01", null, "running"),
        sourceProvider: "gitlab",
        sourceApiUrl,
      };
      insertMigration(blocker);
      seedJob(blocker, "importing", "saved-guid");
      const checkpoint = getGhesImportJobByMigrationId(blocker.id);
      recoverInterruptedMigrations(getDb());
      expect(getMigration(blocker.id)?.state).toBe("reconciliation_required");
      const next = enterprise("02", "next", "queued");
      insertMigration(next);
      activeMigrationRuns.enqueue(next.id, request("acme/02"));
      const executor = getRegisteredMigrationExecutor(next);
      using run = spyOn(executor, "run").mockImplementation(async () => ({
        ...next,
        state: "succeeded",
      }));
      try {
        expect(shouldQueueMigration(next)).toBe(true);
        expect(() => confirmRestart(blocker.id, "acme-cloud/wrong")).toThrow("exactly match");
        expect(shouldQueueMigration(next)).toBe(true);
        expect(confirmRestart(blocker.id, "acme-cloud/01")).toMatchObject({ state: "failed" });
        // The import may have been applied, so the GUID stays and no new import is offered.
        expect(() => restart(blocker.id, {})).toThrow("import outcome");
        expect(getGhesImportJobByMigrationId(blocker.id)).toEqual(checkpoint);
        await Bun.sleep(0);
        expect(run).toHaveBeenCalledTimes(1);
        expect(getMigration(next.id)?.state).toBe("succeeded");
      } finally {
        activeMigrationRuns.dropQueued(next.id);
      }
    },
  );

  test("serializes GHES admissions and drains without blocking cloud work", () => {
    for (const id of ["01", "02", "03"]) {
      insertMigration({
        ...migration(id, "queued"),
        sourceProvider: "bitbucket-server",
        targetPlatform: "ghes",
        targetProfileId: "enterprise",
        targetApiUrl: "https://enterprise.example/api/v3",
      });
      activeMigrationRuns.enqueue(id, request(`acme/${id}`));
    }
    insertMigration(migration("04", "queued"));
    activeMigrationRuns.enqueue("04", request("acme/04"));
    const launched: string[] = [];
    const launch = (id: string) => {
      launched.push(id);
      return true;
    };
    const enterprise = { ...migration("new", "pending"), targetPlatform: "ghes" } as const;
    expect(shouldQueueMigration(enterprise)).toBe(false);
    drainMigrationQueue(launch);
    expect(launched).toEqual(["01", "04"]);
    expect(shouldQueueMigration(enterprise)).toBe(true);
    expect(shouldQueueMigration(migration("cloud", "pending"))).toBe(false);
    updateMigrationState("01", "succeeded");
    drainMigrationQueue(launch);
    expect(launched).toEqual(["01", "04", "02"]);
    expect(getMigration("03")?.state).toBe("queued");
    activeMigrationRuns.dropQueued("03");
  });
  test("stops cleanly when no queued migration exists", () => {
    let launches = 0;
    drainMigrationQueue(() => {
      launches += 1;
      return true;
    });
    expect(launches).toBe(0);
  });

  test.each(["refuses", "throws"])("releases capacity when the launcher %s", (mode) => {
    using log = spyOn(console, "error").mockImplementation(() => {});
    for (const row of [
      enterprise("01", null, "queued"),
      enterprise("02", null, "queued"),
      migration("03", "queued"),
    ]) {
      insertMigration(row);
      activeMigrationRuns.enqueue(row.id, request(row.id));
    }
    const launched: string[] = [];
    drainMigrationQueue((id) => {
      if (id === "01") {
        if (mode === "throws") throw new Error("fixture detail");
        return false;
      }
      launched.push(id);
      return true;
    });
    expect(launched).toEqual(["02", "03"]);
    expect(getMigration("01")).toMatchObject({
      state: "failed",
      completedAt: expect.any(String),
      failureReason: "Migration could not be launched",
    });
    expect(cancel("01")).toBe(false);
    expect(getCapacityUsage()).toBe(2);
    expect(log.mock.calls).toEqual([["[manager] Could not launch claimed migration 01"]]);
  });

  test("publishes the durable launch failure and closes the migration stream", async () => {
    using log = spyOn(console, "error");
    log.mockImplementation(() => {});
    insertMigration(migration("01", "queued"));
    activeMigrationRuns.enqueue("01", request("acme/01"));
    const migrationStream = new ReadableStream<string>({
      start: (controller) => {
        subscribeToMigrationEvents("01", controller);
      },
    });
    let unsubscribeGlobal = () => {};
    const globalStream = new ReadableStream<string>({
      start: (controller) => {
        unsubscribeGlobal = subscribeToGlobalMigrationEvents(controller);
      },
    });
    try {
      drainMigrationQueue(() => false);
      const events = getEvents("01");
      expect(events).toHaveLength(1);
      const event = events[0]!;
      expect(event).toMatchObject({
        migrationId: "01",
        eventType: "failure",
        phase: "FAILED",
        payload: { error: "Migration could not be launched" },
        createdAt: getMigration("01")?.completedAt,
      });
      const reader = migrationStream.getReader();
      const { value } = await reader.read();
      expect(value?.split("\n")[0]).toBe(`id: ${event.id}`);
      expect(JSON.parse(value!.split("\n")[1]!.slice(6))).toEqual(event);
      expect((await globalStream.getReader().read()).value).toBe(value);
      expect((await reader.read()).value).toBe('data: {"type":"done","state":"failed"}\n\n');
      expect((await reader.read()).done).toBe(true);
    } finally {
      unsubscribeGlobal();
    }
  });

  test("fails a claimed migration when its secret request is missing", () => {
    using consoleError = spyOn(console, "error");
    consoleError.mockImplementation(() => {});
    insertMigration(migration("01", "queued"));
    drainMigrationQueue(() => true);
    expect(getMigration("01")).toMatchObject({
      state: "failed",
      failureReason: "Queued migration request lost (internal error)",
    });
  });

  test("keeps a slot for a terminal migration whose promise is settling", () => {
    for (let index = 0; index < MAX_CONCURRENT_MIGRATIONS - 1; index += 1) {
      insertMigration(migration(String(index).padStart(2, "0"), "running"));
    }
    insertMigration(migration("settling", "pending"));
    const registration = activeMigrationRuns.claim("settling");
    if (!registration) throw new Error("settling run was not claimed");
    activeMigrationRuns.attach("settling", registration.token, Promise.resolve());
    updateMigrationState("settling", "succeeded");
    insertMigration(migration("queued", "queued"));
    activeMigrationRuns.enqueue("queued", request("acme/queued"));

    try {
      expect(getCapacityUsage()).toBe(MAX_CONCURRENT_MIGRATIONS);
      drainMigrationQueue(() => true);
      expect(getMigration("queued")?.state).toBe("queued");
    } finally {
      activeMigrationRuns.finish("settling", registration.token);
      activeMigrationRuns.dropQueued("queued");
    }
  });

  test("preserves settling capacity and GHES serialization with unreadable active run metadata", () => {
    const settling = enterprise("settling", null, "failed");
    insertMigration(settling);
    const registration = activeMigrationRuns.claim(settling.id)!;
    activeMigrationRuns.attach(settling.id, registration.token, Promise.resolve());
    try {
      getDb().run("UPDATE migrations SET source_counts='unreadable'");
      expect(getCapacityUsage()).toBe(1);
      expect(shouldQueueMigration(enterprise("next", null, "pending"))).toBe(true);
      expect(shouldQueueMigration(migration("cloud", "pending"))).toBe(false);
    } finally {
      activeMigrationRuns.finish(settling.id, registration.token);
    }
  });

  test("drains past an unreadable queued row while preserving its remote evidence", () => {
    for (const id of ["01", "02"]) {
      insertMigration(migration(id, "queued"));
      activeMigrationRuns.enqueue(id, request(`acme/${id}`));
    }
    getDb().run(
      "UPDATE migrations SET target_counts='unreadable', github_migration_id='saved' WHERE id='01'",
    );
    const launched: string[] = [];
    try {
      drainMigrationQueue((id) => {
        launched.push(id);
        return true;
      });
      expect(launched).toEqual(["02"]);
      expect(
        getDb().query("SELECT state, github_migration_id FROM migrations WHERE id='01'").get(),
      ).toEqual({ state: "reconciliation_required", github_migration_id: "saved" });
      expect(activeMigrationRuns.takeQueued("01")).toBeUndefined();
    } finally {
      for (const id of ["01", "02"]) activeMigrationRuns.dropQueued(id);
    }
  });

  test("promotes queued migrations in FIFO order up to available capacity", () => {
    for (let index = 0; index < MAX_CONCURRENT_MIGRATIONS - 2; index += 1) {
      insertMigration(migration(String(index).padStart(2, "0"), "running"));
    }
    for (const id of ["10", "11", "12"]) {
      insertMigration(migration(id, "queued"));
      activeMigrationRuns.enqueue(id, request(`acme/${id}`));
    }
    const launched: string[] = [];
    drainMigrationQueue((id) => {
      launched.push(id);
      return true;
    });

    expect(launched).toEqual(["10", "11"]);
    expect(getMigration("10")?.state).toBe("pending");
    expect(getMigration("11")?.state).toBe("pending");
    expect(getMigration("12")?.state).toBe("queued");
    activeMigrationRuns.dropQueued("12");
  });
});

describe("batch admission serialization", () => {
  test("only an exporter-backed GHES batch waits on a failed sibling", () => {
    const failed = enterprise("01", "batch", "failed");
    const queued = enterprise("02", "batch", "queued");
    insertMigration(failed);
    insertMigration(queued);
    expect(isBatchAdmissionBlocked(queued)).toBe(true);
    expect(isBatchAdmissionBlocked({ ...queued, batchId: null })).toBe(false);
    expect(isBatchAdmissionBlocked({ ...queued, sourceProvider: "gitlab" })).toBe(true);
    expect(isBatchAdmissionBlocked({ ...queued, sourceProvider: "github" })).toBe(false);
    expect(isBatchAdmissionBlocked({ ...queued, targetPlatform: "ghec" })).toBe(false);
  });
});

test("selects queued work in order across an occupied appliance and a held batch", () => {
  insertMigration(enterprise("01", "held", "failed"));
  insertMigration(enterprise("02", "held", "queued"));
  insertMigration(enterprise("03", "active", "pending"));
  insertMigration(enterprise("04", "unrelated", "queued"));
  for (const [id, sourceProvider] of [
    ["07", "bitbucket-server"],
    ["06", "gitlab"],
    ["05", "github"],
  ] as const) {
    insertMigration({
      ...migration(id, "queued"),
      sourceProvider,
      batchId: "held",
      startedAt: migration("05", "queued").startedAt,
    });
  }

  function drainEligible(): string[] {
    const selected: string[] = [];
    let row = getNextQueuedMigration(isGhesSlotHeld());
    while (row) {
      selected.push(row.id);
      updateMigrationState(row.id, "succeeded");
      row = getNextQueuedMigration(isGhesSlotHeld());
    }
    return selected;
  }

  expect(drainEligible()).toEqual(["05", "06", "07"]);
  updateMigrationState("03", "succeeded");
  expect(drainEligible()).toEqual(["04"]);
  expect(getMigration("02")?.state).toBe("queued");
  updateMigrationState("01", "succeeded");
  expect(drainEligible()).toEqual(["02"]);
});

test.each(["auditing", "unlocking", "succeeded"] as const)(
  "GHES restart retains visibility after import at %s",
  (phase) => {
    const saved = enterprise("01", null, "failed");
    saved.requestOptions = JSON.stringify({ targetRepoVisibility: "private" });
    insertMigration(saved);
    seedJob(saved, phase, "saved-guid");
    insertMigration(enterprise("02", null, "running"));
    saveTargetVisibility(
      { id: saved.targetProfileId, apiUrl: saved.targetApiUrl },
      ["public"],
      "public",
    );
    expect(() => restart(saved.id, { targetRepoVisibility: "internal" })).toThrow(
      "Internal isn’t allowed",
    );
    const restarted = restart(saved.id, {});
    try {
      expect(JSON.parse(restarted.requestOptions!)).toHaveProperty(
        "targetRepoVisibility",
        "private",
      );
      expect(getGhesImportJobByMigrationId(saved.id)?.ghesImportId).toBe("saved-guid");
    } finally {
      activeMigrationRuns.dropQueued(saved.id);
    }
  },
);

test.each(["immediate", "queued"] as const)(
  "a removed organization quarantines the %s GHES restart with a saved GUID",
  (timing) => {
    const saved = enterprise("01", null, "failed");
    insertMigration(saved);
    seedJob(saved, "auditing", "saved-guid");
    const remove = () => getDb().run("DELETE FROM target_organizations");
    const executor = getRegisteredMigrationExecutor(saved);
    using run = spyOn(executor, "run").mockRejectedValue(new Error("unexpected launch"));
    if (timing === "queued") {
      insertMigration(enterprise("02", null, "running"));
      expect(restart("01", {}).state).toBe("queued");
      remove();
      updateMigrationState("02", "succeeded");
      drainMigrationQueue(() => {
        throw new Error("unexpected launch");
      });
    } else {
      remove();
      expect(() => restart("01", {})).toThrow();
    }
    expect(getMigration("01")).toMatchObject({
      state: "reconciliation_required",
      failureReason: expect.stringContaining("acme-cloud"),
    });
    expect(getGhesImportJobByMigrationId("01")).toMatchObject({
      phase: "auditing",
      ghesImportId: "saved-guid",
    });
    expect(run).not.toHaveBeenCalled();
  },
);

test("restoring queued GHES runs after scope removal distinguishes fresh work from an appliance checkpoint", () => {
  const prior = process.env.GHES_TARGET_ORGS;
  try {
    process.env.GHES_TARGET_ORGS = "other";
    for (const id of ["fresh", "checkpoint"]) {
      const record = {
        ...enterprise(id, null, "queued"),
        sourceProvider: "gitlab" as const,
        sourceApiUrl: "https://gitlab.example/api/v4",
        authMode: "env-pat" as const,
      };
      insertMigration(record);
      if (id === "checkpoint") seedJob(record, "auditing", "saved-guid");
    }
    recoverMigrationRuns({
      launchRecoveredPipeline: () => {
        throw new Error("unexpected launch");
      },
      drainQueue() {},
    });
    expect(getMigration("fresh")).toMatchObject({
      state: "failed",
      failureReason: expect.stringContaining("acme-cloud"),
    });
    expect(getMigration("checkpoint")).toMatchObject({
      state: "reconciliation_required",
      failureReason: expect.stringContaining("acme-cloud"),
    });
    expect(getGhesImportJobByMigrationId("checkpoint")?.ghesImportId).toBe("saved-guid");
  } finally {
    if (prior === undefined) delete process.env.GHES_TARGET_ORGS;
    else process.env.GHES_TARGET_ORGS = prior;
  }
});

test("a shared import claims all queued members in plan order and occupies one slot until settlement", () => {
  for (const id of ["01", "02", "03"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["03", "02"], ["01"]]);
  expect(getNextQueuedMigration()).toBeNull();
  drainMigrationQueue(() => {
    throw new Error("group dispatched by production drain");
  });
  insertMigration(migration("00", "queued"));
  const previous = activeMigrationRuns.claim("02")!;
  try {
    expect(claimNextGroupedImport()).toBeNull();
    expect(getMigration("02")?.state).toBe("queued");
  } finally {
    activeMigrationRuns.finish("02", previous.token);
  }
  const claimed = claimNextGroupedImport()!;
  try {
    expect(claimed.map((member) => member.id)).toEqual(["03", "02"]);
    for (const member of claimed) {
      expect(getMigration(member.id)?.state).toBe("pending");
      expect(activeMigrationRuns.attach(member.id, member.token, Promise.resolve())).toBe(true);
    }
    expect(getCapacityUsage()).toBe(1);
    expect(claimNextGroupedImport()).toBeNull();
    for (const member of claimed) updateMigrationState(member.id, "succeeded");
    expect(getCapacityUsage()).toBe(1);
    expect(claimNextGroupedImport()).toBeNull();
  } finally {
    for (const member of claimed) activeMigrationRuns.finish(member.id, member.token);
  }
  const next = claimNextGroupedImport()!;
  expect(next.map((member) => member.id)).toEqual(["01"]);
  for (const member of next) activeMigrationRuns.finish(member.id, member.token);
});

test("invalid plans roll back and a nonqueued member prevents the whole claim", () => {
  for (const id of ["01", "02"]) insertMigration(enterprise(id, "grouped", "queued"));
  expect(() => saveGroupedImportPlan("grouped", [["01", "other"]])).toThrow();
  expect(getNextQueuedMigration()?.id).toBe("01");
  saveGroupedImportPlan("grouped", [["01", "02"]]);
  updateMigrationState("02", "cancelled");
  expect(claimNextGroupedImport()).toBeNull();
  expect(getMigration("01")?.state).toBe("queued");
});

test("an incomplete earlier import does not stall another queued import", () => {
  for (const id of ["01", "02", "03"]) insertMigration(enterprise(id, "batch", "queued"));
  saveGroupedImportPlan("batch", [["01", "02"], ["03"]]);
  updateMigrationState("02", "cancelled");
  const claims = claimNextGroupedImport()!;
  try {
    expect(claims.map((c) => c.id)).toEqual(["03"]);
  } finally {
    for (const c of claims) activeMigrationRuns.finish(c.id, c.token);
  }
});

test("a write failure rolls back every shared member and releases their tokens", () => {
  for (const id of ["01", "02"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["01", "02"]]);
  getDb().run(`CREATE TRIGGER stop_group BEFORE UPDATE OF state ON migrations
    WHEN OLD.id = '02' BEGIN SELECT RAISE(ABORT, 'write interrupted'); END`);
  expect(() => claimNextGroupedImport()).toThrow("write interrupted");
  expect(getMigration("01")?.state).toBe("queued");
  getDb().run("DROP TRIGGER stop_group");
  const members = claimNextGroupedImport()!;
  expect(members).toHaveLength(2);
  for (const member of members) activeMigrationRuns.finish(member.id, member.token);
});

test("the whole import waits for capacity and refuses a follower checkpoint", async () => {
  for (const id of ["01", "02"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["01", "02"]]);
  for (let index = 0; index < MAX_CONCURRENT_MIGRATIONS; index++)
    insertMigration(migration(String(index + 20), "running"));
  expect(claimNextGroupedImport()).toBeNull();
  updateMigrationState("20", "succeeded");
  seedJob(enterprise("02", "grouped", "queued"), "importing", "saved-guid");
  launchGroupedImport(() => {});
  await Bun.sleep(0);
  for (const id of ["01", "02"]) expect(getMigration(id)?.state).toBe("reconciliation_required");
  expect(getGhesImportJobByMigrationId("02")?.ghesImportId).toBe("saved-guid");
});

test("a member action cancels its whole import and batch counts each retry once", () => {
  for (const id of ["01", "02"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["01", "02"]]);
  const previous = setGroupedMemberPolicy(() => true);
  try {
    expect(cancel("02")).toBe(true);
    expect(getMigration("01")?.state).toBe("cancelled");
    insertMigration(enterprise("busy", "unrelated", "running"));
    expect(restartBatch("grouped", {})).toEqual({ restarted: 2, errors: [] });
    expect(getNextQueuedMigration()).toBeNull();
  } finally {
    setGroupedMemberPolicy(previous);
  }
});

function failedGroup(missing: string) {
  for (const id of ["01", "02", "03"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["01", "02", "03"]]);
  for (const id of ["01", "02", "03"])
    updateMigrationState(id, "failed", { failureReason: "Archive check failed" });
  seedJob(enterprise("01", "grouped", "failed"), "failed", null);
  getDb().run("UPDATE ghes_import_jobs SET archive_path='completed.tgz'");
  getDb()
    .query(
      "UPDATE migration_batch_items SET archive_missing = migration_id = ?, archive_problem = 'Archive check failed'",
    )
    .run(missing);
}

test.each(["01", "02"])(
  "exclude missing %s and claim the remaining repositories for fresh export",
  (missing) => {
    failedGroup(missing);
    const previous = setGroupedMemberPolicy(() => true);
    try {
      const retained = ["01", "02", "03"].filter((id) => id !== missing);
      insertMigration(enterprise("busy", "unrelated", "running"));
      restart("03", {}, null, true);
      updateMigrationState("busy", "succeeded");
      expect(groupedArchiveFailures("03")).toEqual([
        { id: missing, missing: true, problem: "Archive check failed" },
      ]);
      expect(getMigration(missing)).toMatchObject({
        state: "failed",
        failureReason: "Archive check failed",
      });
      expect(() => restart(missing, {})).toThrow("excluded");
      expect(getRestartableBatchCount("grouped")).toBe(0);
      expect(getNextQueuedMigration()).toBeNull();
      const claims = claimNextGroupedImport()!;
      try {
        expect(claims.map((c) => c.id)).toEqual(retained);
      } finally {
        for (const claim of claims ?? []) activeMigrationRuns.finish(claim.id, claim.token);
      }
      expect(getGhesImportJobByMigrationId("01")?.sourceWasArchived).toBe(true);
    } finally {
      setGroupedMemberPolicy(previous);
    }
  },
);

test("an uncertain sibling checkpoint or settling token refuses the whole fresh restart", () => {
  failedGroup("02");
  const previous = setGroupedMemberPolicy(() => true);
  try {
    const claim = activeMigrationRuns.claim("03")!;
    try {
      expect(() => restart("01", {}, null, true)).toThrow("stopped");
    } finally {
      activeMigrationRuns.finish("03", claim.token);
    }
    getDb().run("UPDATE ghes_import_jobs SET phase='preparing', ghes_import_id='guid'");
    expect(() => restart("02", {}, null, true)).toThrow("unresolved checkpoint");
    expect(getGhesImportJobByMigrationId("01")?.ghesImportId).toBe("guid");
    expect(groupedArchiveFailures("02")).toHaveLength(3);
    expect(getEvents("01")).toEqual([]);
    expect(getMigration("03")?.state).toBe("failed");
  } finally {
    setGroupedMemberPolicy(previous);
  }
});

test("cancelling a claimed member aborts all runs only after the whole import was updated", () => {
  for (const id of ["01", "02"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["01", "02"]]);
  const claims = claimNextGroupedImport()!;
  try {
    getDb().run(
      "CREATE TRIGGER interrupted BEFORE UPDATE OF state ON migrations WHEN OLD.id='02' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    expect(() => cancel("01")).toThrow("interrupted");
    expect(claims.some((claim) => claim.signal.aborted)).toBe(false);
    expect(getMigration("01")?.state).toBe("pending");
    getDb().run("DROP TRIGGER interrupted");
    expect(cancelBatch("grouped")).toBe(2);
    expect(claims.every((claim) => claim.signal.aborted)).toBe(true);
    expect(getMigration("01")?.state).toBe("cancelling");
  } finally {
    for (const claim of claims) activeMigrationRuns.finish(claim.id, claim.token);
  }
});

describe("interrupted shared imports", () => {
  function seedGroup() {
    for (const id of ["01", "02", "03", "04"])
      insertMigration({
        ...enterprise(id, "batch", "queued"),
        sourceApiUrl: "https://bitbucket.example",
        authMode: "env-pat",
      });
    saveGroupedImportPlan("batch", [["01", "02", "03"], ["04"]]);
    getDb().run(
      "UPDATE migration_batch_items SET import_position = NULL, archive_missing = 1 WHERE migration_id = '03'",
    );
    updateMigrationState("03", "failed", {
      failureReason: "Missing from export",
      completedAt: new Date().toISOString(),
    });
    updateMigrationState("01", "running");
    updateMigrationState("02", "pending");
  }

  test.each(["exporting", "importing", "auditing", "unlocking"] as const)(
    "keeps the entire interrupted %s import stopped with its original checkpoint",
    (phase) => {
      seedGroup();
      seedJob(getMigration("01")!, phase, phase === "exporting" ? null : "saved-guid");
      const job = getGhesImportJobByMigrationId("01");
      migrateStore.onInit!(getDb());
      for (const id of ["01", "02"])
        expect(getMigration(id)?.state).toBe("reconciliation_required");
      if (phase !== "exporting") expect(isGhesSlotHeld()).toBe(true);
      expect(getMigration("03")?.failureReason).toBe("Missing from export");
      expect(getMigration("04")?.state).toBe("queued");
      expect(getGhesImportJobByMigrationId("01")).toEqual(job);
    },
  );

  test("an orphaned runner binding survives shared boot and refuses every restart", () => {
    seedGroup();
    seedJob(getMigration("01")!, "unlocking", "saved-guid");
    getDb().run("UPDATE ghes_import_jobs SET runner_binding='unreadable'");
    migrateStore.onInit!(getDb());
    for (const id of ["01", "02"]) {
      expect(getMigration(id)?.state).toBe("reconciliation_required");
      expect(() => restart(id, {})).toThrow();
      expect(() => confirmRestart(id, "acme-cloud/" + id)).toThrow();
    }
    expect(isGhesSlotHeld()).toBeTrue();
    expect(getDb().query("SELECT runner_binding FROM ghes_import_jobs").get()).toEqual({
      runner_binding: "unreadable",
    });
  });

  test("an already settled leader retains the only remote checkpoint during follower recovery", () => {
    seedGroup();
    seedJob(getMigration("01")!, "importing", "saved-guid");
    updateMigrationState("01", "reconciliation_required", {
      failureReason: "Check the original GUID",
    });
    recoverInterruptedMigrations(getDb());
    expect(getMigration("01")?.failureReason).toBe("Check the original GUID");
    expect(getMigration("02")?.state).toBe("reconciliation_required");
    expect(getMigration("04")?.state).toBe("queued");
    expect(getGhesImportJobByMigrationId("01")?.ghesImportId).toBe("saved-guid");
  });

  test("settles a local interruption together and rolls back on a follower write failure", () => {
    seedGroup();
    getDb().run(`CREATE TRIGGER refuse_settlement BEFORE UPDATE OF state ON migrations
      WHEN OLD.id = '02' BEGIN SELECT RAISE(ABORT, 'write interrupted'); END`);
    expect(() => recoverInterruptedMigrations(getDb())).toThrow("write interrupted");
    expect(getMigration("01")?.state).toBe("running");
    expect(getMigration("02")?.state).toBe("pending");
    getDb().run("DROP TRIGGER refuse_settlement");
    recoverInterruptedMigrations(getDb());
    for (const id of ["01", "02"]) expect(getMigration(id)?.state).toBe("failed");
  });
});

function destinationCountsResponse(url: string) {
  if (url.endsWith("/graphql")) {
    return Response.json({
      data: {
        repository: {
          refs: { totalCount: 2 },
          tags: { totalCount: 1 },
          issues: { totalCount: 4 },
          pullRequests: { totalCount: 3 },
          releases: { totalCount: 0 },
        },
      },
    });
  }
  expect(url).toContain("/commits?");
  return Response.json([{ sha: "fixture" }]);
}

test("a disposable grouped batch releases its slot while paced destination counts are pending", async () => {
  const token = process.env.GHES_TARGET_TOKEN;
  process.env.GHES_TARGET_TOKEN = "fixture";
  for (const id of ["01", "02", "03"]) insertMigration(enterprise(id, "grouped", "queued"));
  saveGroupedImportPlan("grouped", [["02", "03"], ["01"]]);
  const imported = claimNextGroupedImport()!;
  const began = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  const requests: number[] = [];
  const worker = createDestinationCountWorker({
    spacingMs: 20,
    async fetch(url) {
      requests.push(Date.now());
      began.resolve();
      await unblock.promise;
      return destinationCountsResponse(String(url));
    },
  });
  let next: ReturnType<typeof claimNextGroupedImport> = null;
  let collecting: Promise<void> | undefined;
  try {
    settleGroup(imported, { ...getMigration("02")!, state: "succeeded" });
    for (const member of imported) activeMigrationRuns.finish(member.id, member.token);
    collecting = worker.tick();
    await Promise.race([
      began.promise,
      collecting?.then(() => {
        throw new Error("Count worker finished without reading the destination");
      }),
    ]);
    expect(getMigrationStats().resources.migrationCount).toBe(0);
    next = claimNextGroupedImport();
    expect(next?.map((member) => member.id)).toEqual(["01"]);
    expect(getMigration("01")?.state).toBe("pending");

    unblock.resolve();
    await collecting;
    worker.stop();
    expect(getMigrationStats().resources.migrationCount).toBe(1);
    // An already queued sibling is picked up by a replacement worker.
    const restarted = createDestinationCountWorker({
      spacingMs: 20,
      async fetch(url) {
        requests.push(Date.now());
        return destinationCountsResponse(String(url));
      },
    });
    try {
      await restarted.tick();
    } finally {
      restarted.stop();
    }
    expect(getMigration("02")?.targetCountsObservedAt).toEqual(expect.any(String));
    expect(getMigration("03")?.targetCountsObservedAt).toEqual(expect.any(String));
    expect(getMigrationStats().resources).toMatchObject({
      commits: 2,
      branches: 4,
      releases: 0,
      migrationCount: 2,
    });
    expect(requests).toHaveLength(4);
    expect(requests[1]! - requests[0]!).toBeGreaterThanOrEqual(18);
    expect(requests[3]! - requests[2]!).toBeGreaterThanOrEqual(18);
  } finally {
    worker.stop();
    unblock.resolve();
    await collecting;
    for (const member of [...imported, ...(next ?? [])])
      activeMigrationRuns.finish(member.id, member.token);
    if (token === undefined) delete process.env.GHES_TARGET_TOKEN;
    else process.env.GHES_TARGET_TOKEN = token;
  }
});

test("a rate-limited destination pauses both existing and newly queued count reads", async () => {
  const token = process.env.GHES_TARGET_TOKEN;
  process.env.GHES_TARGET_TOKEN = "fixture";
  const fetch = spyOn(
    {
      request: async () =>
        Response.json(
          { message: "rate limited" },
          {
            status: 429,
            headers: { "retry-after": "120" },
          },
        ),
    },
    "request",
  );
  const worker = createDestinationCountWorker({ fetch, spacingMs: 0 });
  try {
    for (const id of ["01", "02", "03"]) {
      insertMigration(enterprise(id, "grouped", "pending"));
      updateMigrationState(id, "succeeded", { completedAt: new Date().toISOString() });
    }
    const before = Date.now();
    enqueueDestinationCounts("01", before);
    enqueueDestinationCounts("02", before + 1);
    await worker.tick();
    enqueueDestinationCounts("03");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(nextDestinationCounts(before + 119_000)).toBeNull();
    expect(nextDestinationCounts(before + 130_000)?.id).toBe("02");
    expect(getMigrationStats().resources.migrationCount).toBe(0);
  } finally {
    worker.stop();
    if (token === undefined) delete process.env.GHES_TARGET_TOKEN;
    else process.env.GHES_TARGET_TOKEN = token;
  }
});

test("queued count work and destination cooldown survive reopening the disposable store", () => {
  const directory = mkdtempSync(join(tmpdir(), "destination-counts-"));
  const file = join(directory, "migrate.db");
  closeStore();
  try {
    initStore(file, [authStore, migrateStore]);
    const member = enterprise("01", "grouped", "pending");
    const now = Date.now();
    insertMigration(member);
    updateMigrationState(member.id, "succeeded", { completedAt: new Date(now).toISOString() });
    enqueueDestinationCounts(member.id, now);
    pauseDestinationCounts(member.targetApiUrl, now + 120_000);
    closeStore();

    initStore(file, [authStore, migrateStore]);
    expect(nextDestinationCounts(now + 119_999)).toBeNull();
    expect(nextDestinationCounts(now + 120_000)).toEqual({ id: member.id, attempts: 0 });
    expect(getMigration(member.id)?.state).toBe("succeeded");
  } finally {
    closeStore();
    rmSync(directory, { recursive: true, force: true });
  }
});
