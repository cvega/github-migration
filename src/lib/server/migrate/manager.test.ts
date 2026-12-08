import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { saveTargetVisibility } from "$lib/server/core/target-visibility";
import { getRestartableBatchCount } from "./database/batches";
import { getEvents } from "./database/events";
import { getMigration } from "./database/migrations";
import { insertSavedMigration as insertMigration } from "./database/saved-destination.fixture";
import { migrateStore } from "./database/schema";
import { getRegisteredMigrationExecutor } from "./executors/registry";
import {
  cancel,
  confirmRestart,
  recoverOrphans,
  reopenMigrationAdmission,
  restart,
  restartBatch,
  retireMigrations,
  start,
  startBatch,
} from "./manager";
import { MAX_CONCURRENT_MIGRATIONS } from "./runs/queue";

function migration(id: string, state: Migration["state"]): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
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
    authMode: null,
    requestOptions: null,
  };
}

beforeEach(() => {
  initStore(":memory:", [authStore, migrateStore]);
  getDb().run(
    "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','dest'), ('enterprise','https://enterprise.example/api/v3','dest')",
  );
});
afterEach(closeStore);

describe("migration manager", () => {
  test("applies the current visibility policy to starts, batches and restarts", async () => {
    const target = { id: "ghec", apiUrl: "https://api.github.com" };
    const input = { sourceRepo: "org/repo", targetOrg: "dest", targetProfileId: target.id };
    const executor = getRegisteredMigrationExecutor({
      sourceProvider: "github",
      targetPlatform: "ghec",
    });
    using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
      ...getMigration(id!)!,
      state: "failed",
    }));
    saveTargetVisibility(target, ["public", "internal"], "internal");
    const denied = "Private isn’t allowed for GitHub Enterprise Cloud";
    expect(() => start({ ...input, targetRepoVisibility: "private" })).toThrow(denied);
    const batch = { ...input, repos: [input.sourceRepo] };
    expect(() => startBatch({ ...batch, targetRepoVisibility: "private" })).toThrow(denied);
    const job = start(input);
    expect(JSON.parse(job.requestOptions!)).toHaveProperty("targetRepoVisibility", "internal");
    startBatch(batch, "batch");
    await Bun.sleep(0);
    expect(run.mock.calls.map(([req]) => req.targetRepoVisibility)).toEqual([
      "internal",
      "internal",
    ]);
    saveTargetVisibility(target, ["private", "public"], "public");
    restart(job.id, { targetRepoVisibility: "private" });
    expect(restartBatch("batch", { targetRepoVisibility: "private" }).restarted).toBe(1);
    await Bun.sleep(0);
    restart(job.id, {});
    expect(restartBatch("batch", {}).restarted).toBe(1);
    await Bun.sleep(0);
    expect(run.mock.calls.slice(-2).map(([req]) => req.targetRepoVisibility)).toEqual([
      "private",
      "private",
    ]);
    saveTargetVisibility(target, ["public"], "public");
    expect(() => restart(job.id, { targetRepoVisibility: "private" })).toThrow(denied);
    expect(restartBatch("batch", { targetRepoVisibility: "private" }).errors[0]?.error).toBe(
      denied,
    );
    restart(job.id, {});
    expect(restartBatch("batch", {}).restarted).toBe(1);
    await Bun.sleep(0);
    expect(run.mock.calls.slice(-2).map(([req]) => req.targetRepoVisibility)).toEqual([
      "public",
      "public",
    ]);
  });

  test("reports an unreadable restart candidate by ID", () => {
    insertMigration({ ...migration("unreadable", "failed"), batchId: "batch" });
    getDb().run("UPDATE migrations SET warnings_count='unreadable'");
    expect(restartBatch("batch", {})).toMatchObject({
      restarted: 0,
      errors: [{ id: "unreadable" }],
    });
  });

  test("records system recovery of an approved checkpoint once and resumes its saved ID", async () => {
    const prior = process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
    const priorSource = process.env.GITHUB_SOURCE_URL;
    const priorAuth = process.env.GITHUB_SOURCE_TOKEN;
    process.env.GITHUB_SOURCE_TOKEN = "fixture";
    const host = "https://source.example/api/v3";
    const record = {
      ...migration("checkpoint", "running"),
      sourceApiUrl: host,
      authMode: "env-pat" as const,
      githubMigrationId: "saved-id",
      requestOptions: JSON.stringify({ noSslVerify: true, targetRepoVisibility: "private" }),
    };
    const executor = getRegisteredMigrationExecutor(record);
    using resume = spyOn(executor, "resume").mockImplementation(async (m) => ({
      ...m,
      state: "succeeded",
    }));
    using run = spyOn(executor, "run").mockImplementation(async () => {
      throw new Error("unexpected submission");
    });
    try {
      process.env.GITHUB_SOURCE_URL = host;
      process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = host;
      insertMigration(record);
      saveTargetVisibility({ id: "ghec", apiUrl: "https://api.github.com" }, ["public"], "public");
      recoverOrphans();
      await Bun.sleep(0);
      expect(resume.mock.calls[0]?.[0].githubMigrationId).toBe("saved-id");
      expect(JSON.parse(resume.mock.calls[0]![0].requestOptions!)).toHaveProperty(
        "targetRepoVisibility",
        "private",
      );
      expect(JSON.parse(getMigration(record.id)!.requestOptions!)).toHaveProperty(
        "targetRepoVisibility",
        "private",
      );
      expect(run).not.toHaveBeenCalled();
      expect(
        getDb()
          .query("SELECT actor_user_id, metadata FROM audit_events WHERE resource_id = ?")
          .all(record.id),
      ).toEqual([
        {
          actor_user_id: null,
          metadata: JSON.stringify({
            operation: "recovery",
            outcome: "allowed",
            noSslVerify: true,
            actor: "system",
            sourceOrigin: new URL(host).origin,
          }),
        },
      ]);
    } finally {
      if (priorAuth === undefined) delete process.env.GITHUB_SOURCE_TOKEN;
      else process.env.GITHUB_SOURCE_TOKEN = priorAuth;
      if (priorSource === undefined) delete process.env.GITHUB_SOURCE_URL;
      else process.env.GITHUB_SOURCE_URL = priorSource;
      if (prior === undefined) delete process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
      else process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = prior;
    }
  });
  test("audits approved TLS overrides and rechecks policy at dispatch and restart", async () => {
    const prior = process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
    const sourceApiUrl = "https://source.example/api/v3";
    const executor = getRegisteredMigrationExecutor({
      sourceProvider: "github",
      targetPlatform: "ghec",
    });
    using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
      ...getMigration(id!)!,
      state: "failed",
    }));
    try {
      process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = sourceApiUrl;
      const job = start({
        sourceApiUrl,
        sourceRepo: "org/test",
        targetOrg: "dest",
        noSslVerify: true,
      });
      delete process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
      await Bun.sleep(0);
      expect(run).not.toHaveBeenCalled();
      expect(() => restart(job.id, {})).toThrow("GITHUB_SOURCE_INSECURE_TLS_URLS");
      process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = sourceApiUrl;
      expect(restart(job.id, {})).not.toHaveProperty("noSslVerify");
      await Bun.sleep(0);
      expect(run.mock.calls[0]?.[0].noSslVerify).toBe(true);
      expect(
        getDb()
          .query(
            "SELECT metadata FROM audit_events WHERE resource_id = ? AND action = 'migration.source_tls_override' ORDER BY id",
          )
          .all(job.id),
      ).toEqual(
        [
          ["start", "admitted", "system"],
          ["dispatch", "denied", "system"],
          ["restart", "admitted", "system"],
          ["dispatch", "allowed", "system"],
        ].map(([operation, outcome, actor]) => ({
          metadata: JSON.stringify({
            operation,
            outcome,
            noSslVerify: true,
            actor,
            sourceOrigin: new URL(sourceApiUrl).origin,
          }),
        })),
      );
    } finally {
      if (prior === undefined) delete process.env.GITHUB_SOURCE_INSECURE_TLS_URLS;
      else process.env.GITHUB_SOURCE_INSECURE_TLS_URLS = prior;
    }
  });
  test.each(["omitted GHES", "explicit GHES", "cloud"])(
    "executes and restarts the admitted %s host and options",
    async (scenario) => {
      const prior = process.env.GITHUB_SOURCE_URL;
      const priorToken = process.env.GITHUB_SOURCE_TOKEN;
      const host =
        scenario === "cloud" ? "https://api.github.com" : "https://source.example/api/v3";
      process.env.GITHUB_SOURCE_URL = host;
      process.env.GITHUB_SOURCE_TOKEN = "server-fixture";
      const executor = getRegisteredMigrationExecutor({
        sourceProvider: "github",
        targetPlatform: "ghec",
      });
      using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
        ...getMigration(id!)!,
        state: "failed",
      }));
      try {
        const job = start({
          sourceRepo: "org/repo",
          targetOrg: "dest",
          sourceApiUrl: scenario === "explicit GHES" ? host : undefined,
          skipReleases: true,
          targetRepoVisibility: "private",
        });
        await Bun.sleep(0);
        expect(JSON.parse(getMigration(job.id)!.requestOptions!)).toMatchObject({
          sourceApiUrl: host,
          skipReleases: true,
          targetRepoVisibility: "private",
        });
        restart(job.id, {});
        await Bun.sleep(0);
        expect(run).toHaveBeenCalledTimes(2);
        for (const [request] of run.mock.calls)
          expect(request).toMatchObject({
            sourceApiUrl: host,
            skipReleases: true,
            targetRepoVisibility: "private",
          });
        expect(getMigration(job.id)?.requestOptions).not.toContain("fixture");
      } finally {
        if (prior === undefined) delete process.env.GITHUB_SOURCE_URL;
        else process.env.GITHUB_SOURCE_URL = prior;
        if (priorToken === undefined) delete process.env.GITHUB_SOURCE_TOKEN;
        else process.env.GITHUB_SOURCE_TOKEN = priorToken;
      }
    },
  );
  test.each([
    ["ghes", "ghec", "https://api.github.com"],
    ["ghec", "enterprise", "https://api.github.com"],
    ["ghec", "ghec", "https://enterprise.example/api/v3"],
  ] as const)(
    "blocks restarts before resetting a GitLab route whose saved target is %s/%s/%s",
    (targetPlatform, targetProfileId, targetApiUrl) => {
      const record: Migration = {
        ...migration("changed-target", "failed"),
        sourceProvider: "gitlab",
        targetPlatform,
        targetProfileId,
        targetApiUrl,
        batchId: "batch",
      };
      insertMigration(record);
      const changed = `The saved ${targetPlatform.toUpperCase()} target is missing or changed`;
      expect(() => restart(record.id, { targetRepoVisibility: "private" })).toThrow(changed);
      expect(restartBatch("batch", { targetRepoVisibility: "private" })).toMatchObject({
        restarted: 0,
        errors: [{ id: record.id, error: expect.stringContaining(changed) }],
      });
      expect(getMigration(record.id)?.state).toBe("failed");
      expect(getEvents(record.id)).toEqual([]);
    },
  );

  test("admits direct and batch GitLab starts to a custom GHES profile with its identity", async () => {
    const env = { ...process.env };
    const executor = getRegisteredMigrationExecutor({
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example.invalid/api/v4",
      targetPlatform: "ghes",
    });
    using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
      ...getMigration(id!)!,
      state: "succeeded",
    }));
    try {
      process.env.GHES_TARGET_ID = "enterprise";
      process.env.GHES_TARGET_URL = "https://enterprise.example";
      const request = {
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.example.invalid",
        sourceRepo: "org/repo",
        targetOrg: "dest",
        targetProfileId: "enterprise",
      } as const;
      const direct = start(request);
      const batch = startBatch({ ...request, groupRepositories: false, repos: ["org/other"] });
      expect(batch.migrations).toHaveLength(1);
      for (const migration of [direct, ...batch.migrations]) {
        expect(migration).toMatchObject({
          sourceProvider: "gitlab",
          sourceApiUrl: "https://gitlab.example.invalid/api/v4",
          targetProfileId: "enterprise",
          targetPlatform: "ghes",
          targetApiUrl: "https://enterprise.example/api/v3",
        });
      }
      // GHES work is serialized: the batch member waits for the direct start.
      expect(batch.migrations[0]?.state).toBe("queued");
      await Bun.sleep(0);
      expect(run.mock.calls[0]?.[0]).toMatchObject({ id: direct.id, sourceProvider: "gitlab" });
    } finally {
      for (const key of ["GHES_TARGET_ID", "GHES_TARGET_URL"]) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
    }
  });
  test.each([
    ["saved options name another destination", { targetProfileId: "retired-enterprise" }, false],
    ["a cloud row holds an appliance checkpoint", {}, true],
  ] as const)("refuses to restart or batch-restart a row whose %s", (_case, options, ghesJob) => {
    const record: Migration = {
      ...migration("contradictory", "failed"),
      sourceProvider: "gitlab",
      batchId: "contradictory-batch",
      requestOptions: JSON.stringify({ targetRepoVisibility: "private", ...options }),
    };
    insertMigration(record);
    if (ghesJob)
      getDb()
        .prepare(`INSERT INTO ghes_import_jobs (id, migration_id, phase, ghes_import_id, created_at, updated_at)
          VALUES ('job', 'contradictory', 'failed', 'saved-guid', '', '')`)
        .run();
    expect(() => restart(record.id, {})).toThrow("inconsistent");
    expect(restartBatch("contradictory-batch", {})).toMatchObject({
      restarted: 0,
      errors: [{ id: record.id, error: expect.stringContaining("inconsistent") }],
    });
    expect(getRestartableBatchCount("contradictory-batch")).toBe(0);
    expect(getMigration(record.id)).toMatchObject({ state: "failed" });
    expect(getEvents(record.id)).toEqual([]);
  });
  test("queues work beyond capacity and cancels it without launching", () => {
    for (let index = 0; index < MAX_CONCURRENT_MIGRATIONS; index += 1) {
      insertMigration(migration(`active-${index}`, "running"));
    }
    const queued = start({
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      sourceRepo: "source/queued",
      targetOrg: "target",
    });
    expect(queued.state).toBe("queued");
    expect(queued.requestOptions).not.toContain("source-token");
    expect(cancel(queued.id)).toBe(true);
    expect(getMigration(queued.id)?.state).toBe("cancelled");
    expect(cancel(queued.id)).toBe(false);
    expect(getEvents(queued.id).map((e) => e.payload)).toEqual([
      { message: "Queued migration cancelled before execution" },
    ]);
    expect(cancel("active-0")).toBe(true);
    expect(cancel("active-0")).toBe(false);
    expect(getEvents("active-0").map((e) => e.payload)).toEqual([
      { message: "Migration cancellation requested" },
    ]);
  });

  test("requires exact target confirmation before restart eligibility", () => {
    const record = migration("ambiguous", "reconciliation_required");
    insertMigration(record);
    expect(() => confirmRestart(record.id, "target/wrong")).toThrow(
      'Confirmation must exactly match "target/ambiguous"',
    );
    const confirmed = confirmRestart(record.id, "target/ambiguous");
    expect(confirmed.state).toBe("failed");
    expect(getEvents(record.id).at(-1)).toMatchObject({
      eventType: "step",
      payload: { message: expect.stringContaining("eligible for restart") },
    });
  });
});

describe("migration retirement", () => {
  const host = "https://source.example/api/v3";
  const saved = { source: process.env.GITHUB_SOURCE_URL, token: process.env.GITHUB_SOURCE_TOKEN };

  function checkpointed(id: string): Migration {
    return {
      ...migration(id, "running"),
      sourceApiUrl: host,
      authMode: "env-pat",
      githubMigrationId: "saved-id",
      requestOptions: JSON.stringify({}),
    };
  }

  // Settles only when its signal aborts, like a monitor waiting on a remote import.
  function pendingUntilAborted(reasons: unknown[]) {
    return (migrationRecord: Migration, emit: (event: never) => void, signal?: AbortSignal) =>
      new Promise<Migration>((_, reject) => {
        signal?.addEventListener(
          "abort",
          () => {
            reasons.push(signal.reason);
            (emit as (event: unknown) => void)({
              migrationId: migrationRecord.id,
              eventType: "failure",
              phase: "FAILED",
              payload: { error: "executor observed abort" },
              createdAt: new Date().toISOString(),
            });
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
  }

  beforeEach(() => {
    process.env.GITHUB_SOURCE_URL = host;
    process.env.GITHUB_SOURCE_TOKEN = "fixture";
  });
  afterEach(() => {
    reopenMigrationAdmission();
    if (saved.token === undefined) delete process.env.GITHUB_SOURCE_TOKEN;
    else process.env.GITHUB_SOURCE_TOKEN = saved.token;
    if (saved.source === undefined) delete process.env.GITHUB_SOURCE_URL;
    else process.env.GITHUB_SOURCE_URL = saved.source;
  });

  test("settles a pending executor before handoff and leaves its checkpoint for recovery", async () => {
    const executor = getRegisteredMigrationExecutor(checkpointed("pending"));
    const reasons: unknown[] = [];
    using resume = spyOn(executor, "resume").mockImplementation(pendingUntilAborted(reasons));
    using run = spyOn(executor, "run").mockImplementation(async (options) => ({
      ...migration(options.id ?? "", "succeeded"),
    }));
    insertMigration(checkpointed("pending"));
    recoverOrphans();
    await Bun.sleep(0);
    expect(resume).toHaveBeenCalledTimes(1);
    for (let index = 0; index < MAX_CONCURRENT_MIGRATIONS - 1; index += 1)
      insertMigration(migration(`active-${index}`, "running"));
    const queued = start({ sourceRepo: "org/queued", targetOrg: "dest" });
    expect(queued.state).toBe("queued");

    expect(await retireMigrations()).toBe(true);

    expect(reasons).toHaveLength(1);
    expect(getMigration("pending")).toMatchObject({
      state: "running",
      githubMigrationId: "saved-id",
    });
    expect(getEvents("pending").some((event) => event.eventType === "failure")).toBe(false);
    // Finishing the run must not admit queued work while retired.
    expect(getMigration(queued.id)?.state).toBe("queued");
    expect(() => start({ sourceRepo: "org/late", targetOrg: "dest" })).toThrow(
      "admission is closed",
    );
    expect(() => restart("pending", {})).toThrow("admission is closed");

    // The successor resumes monitoring from the saved ID and never submits again.
    reopenMigrationAdmission();
    recoverOrphans();
    await Bun.sleep(0);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(resume.mock.calls[1]?.[0].githubMigrationId).toBe("saved-id");
    expect(run.mock.calls.map(([options]) => options.id)).toEqual([queued.id]);
    expect(retireMigrations()).resolves.toBe(true);
  });

  test("reports an executor that ignores retirement instead of reporting it settled", async () => {
    const executor = getRegisteredMigrationExecutor(checkpointed("stuck"));
    let release: (value: Migration) => void = () => {};
    using _resume = spyOn(executor, "resume").mockImplementation(
      () => new Promise<Migration>((resolve) => (release = resolve)),
    );
    insertMigration(checkpointed("stuck"));
    recoverOrphans();
    await Bun.sleep(0);

    expect(await retireMigrations(20)).toBe(false);

    release({ ...checkpointed("stuck"), state: "failed", failureReason: "late" });
    await Bun.sleep(0);
    // A late outcome from a retired run is not recorded over the checkpoint.
    expect(getMigration("stuck")).toMatchObject({
      state: "running",
      githubMigrationId: "saved-id",
    });
  });
});

test.each(["success", "authorization changed", "destination changed"] as const)(
  "grouped batch admission, dispatch and settlement: %s",
  async (outcome) => {
    const request = {
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example.invalid/api/v4",
      targetProfileId: "enterprise",
      targetOrg: "dest",
      items: [
        { sourceRepo: "z/two", targetRepo: "second" },
        { sourceRepo: "a/one", targetRepo: "renamed" },
        { sourceRepo: "a/one", targetRepo: "renamed" },
      ],
    } as const;
    const env = { ...process.env };
    process.env.GHES_TARGET_ID = "enterprise";
    process.env.GHES_TARGET_URL = "https://enterprise.example";
    const source = await import("./ports/source-runtime");
    using sizes = spyOn(source, "profiledExportBytes").mockReturnValue(4096);
    const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
    using run = spyOn(executor, "run").mockImplementation(async ({ id, claims, emit }) => {
      expect(claims!.map(({ id }) => getMigration(id)?.targetRepo)).toEqual(["renamed", "second"]);
      emit({
        migrationId: id!,
        eventType: "step",
        phase: "EXPORTING",
        payload: { message: "Starting export" },
        createdAt: "now",
      });
      return { ...getMigration(id!)!, state: "succeeded" };
    });
    const { setGroupedMemberPolicy } = await import("./runs/queue");
    let blocked = false;
    const previous = setGroupedMemberPolicy(
      (member) => !(blocked && member.targetRepo === "second"),
    );
    try {
      const submit = () => startBatch({ ...request, items: [...request.items] }, "group");
      getDb().run(
        "CREATE TRIGGER refuse_plan BEFORE UPDATE OF import_position ON migration_batch_items WHEN NEW.import_position = 1 BEGIN SELECT RAISE(ABORT, 'plan interrupted'); END",
      );
      expect(submit).toThrow("plan interrupted");
      expect(getDb().query("SELECT id FROM migrations").all()).toEqual([]);
      getDb().run("DROP TRIGGER refuse_plan");
      const batch = submit();
      expect(batch.migrations).toHaveLength(2);
      expect(sizes.mock.calls.map((args) => args[2])).toEqual(["z/two", "a/one", "z/two", "a/one"]);
      if (outcome === "authorization changed") blocked = true;
      if (outcome === "destination changed")
        getDb().run("UPDATE migrations SET target_repo='other' WHERE target_repo='second'");
      await Bun.sleep(0);
      const success = outcome === "success";
      expect(run).toHaveBeenCalledTimes(success ? 1 : 0);
      for (const member of batch.migrations) {
        expect(getMigration(member.id)).toMatchObject({
          state: success ? "succeeded" : "failed",
          sourceSizeKb: 4,
        });
        expect(getEvents(member.id).at(-1)?.eventType).toBe(success ? "step" : "failure");
      }
    } finally {
      setGroupedMemberPolicy(previous);
      for (const key of ["GHES_TARGET_ID", "GHES_TARGET_URL"]) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
    }
  },
);
