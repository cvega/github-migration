import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each scenario runs in its own Bun process: an instance owns process-wide
// signal handlers, timers and the data-directory lock. `hot` is a stand-in for
// Vite's `import.meta.hot`, which Bun does not provide.
const PRELUDE = `
  import { mock, spyOn } from "bun:test";
  mock.module("$app/env", () => ({ building: false, dev: true }));
  const { startDashboardInstance } = await import("./src/lib/server/application/dashboard-instance.ts");
  const { createMigrationSourceRuntime } = await import("./src/lib/server/application/adapters/source-runtime.ts");
  const { configureOperatorJobPolicy } = await import("./src/lib/server/application/self-service/jobs.ts");
  const { configureMigrationSourceRuntime } = await import("./src/lib/server/migrate/ports/source-runtime.ts");
  configureMigrationSourceRuntime(createMigrationSourceRuntime());
  configureOperatorJobPolicy();
  const { getRegisteredMigrationExecutor } = await import("./src/lib/server/migrate/executors/registry.ts");
  const { getMigration } = await import("./src/lib/server/migrate/database/migrations.ts");
  const { insertSavedMigration: insertMigration } = await import("./src/lib/server/migrate/database/saved-destination.fixture.ts");
  const { getGhesImportJobByMigrationId, insertGhesImportJob } = await import("./src/lib/server/migrate/database/import-jobs.ts");
  const { getEvents } = await import("./src/lib/server/migrate/database/events.ts");
  const { recoverOrphans, start } = await import("./src/lib/server/migrate/manager.ts");
  const hot = { dispose() {} };
  const dataDirectory = process.env.DATA_DIR;
  const options = { dataDirectory, building: false, dev: true, hot };
  const seq = [];
  const base = {
    batchId: null, githubMigrationId: null, targetProfileId: "ghec", targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com", sourceOrg: "source", targetOrg: "target",
    state: "running", failureReason: null, migrationLogUrl: null, warningsCount: 0,
    sourceCounts: null, targetCounts: null, sourceSizeKb: null,
    startedAt: new Date().toISOString(), completedAt: null, elapsedSeconds: null,
    authMode: "env-pat", requestOptions: "{}",
  };
  // Settles only once its signal aborts, after SETTLE_MS, like a monitor wait.
  const pendingUntilAborted = (tag, signal, onAbort) =>
    new Promise((_, reject) => signal.addEventListener("abort", () => {
      seq.push("abort:" + tag);
      onAbort?.();
      setTimeout(() => { seq.push("settled:" + tag); reject(signal.reason); }, SETTLE_MS);
    }));
  async function seedGitHubRun() {
    const record = { ...base, id: "pending", sourceProvider: "github", githubMigrationId: "saved-id",
      sourceApiUrl: "https://source.example/api/v3", sourceRepo: "pending", targetRepo: "pending" };
    const executor = getRegisteredMigrationExecutor(record);
    let resumes = 0;
    spyOn(executor, "run").mockImplementation(async () => { seq.push("SUBMIT"); throw new Error("no"); });
    spyOn(executor, "resume").mockImplementation((m, emit, signal) => {
      const n = ++resumes;
      seq.push("resume:" + n + ":" + m.githubMigrationId);
      return pendingUntilAborted(n, signal, () => emit({ migrationId: m.id, eventType: "failure",
        phase: "FAILED", payload: { error: "unwinding" }, createdAt: new Date().toISOString() }));
    });
    insertMigration(record);
    recoverOrphans();
    await Bun.sleep(0);
  }
`;

function runChild(body: string, settleMs: number, directory: string) {
  return Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const SETTLE_MS = ${settleMs};\n${PRELUDE}\n${body}`,
    ],
    {
      env: {
        DATA_DIR: directory,
        GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
        GITHUB_SOURCE_URL: "https://source.example/api/v3",
        GITHUB_SOURCE_TOKEN: "fixture",
        BITBUCKET_SOURCE_URL: "https://bitbucket.example",
        BITBUCKET_SOURCE_USERNAME: "fixture",
        BITBUCKET_SOURCE_TOKEN: "fixture",
      },
      timeout: 15_000,
    },
  );
}

function resultOf(result: ReturnType<typeof runChild>) {
  const stdout = result.stdout.toString();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + 7).split("\n")[0] ?? "null");
}

function withDirectory<T>(run: (directory: string) => T): T {
  const directory = mkdtempSync(join(tmpdir(), "gh-migrate-instance-"));
  try {
    return run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a reload detaches pending runs before the successor recovers, without touching them", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `
        await startDashboardInstance(options);
        await seedGitHubRun();
        let admission = "";
        const reloading = startDashboardInstance(options);
        await Bun.sleep(5);
        try { start({ sourceRepo: "org/late", targetOrg: "dest" }); } catch (e) { admission = e.message; }
        await reloading;
        await Bun.sleep(0);
        const row = getMigration("pending");
        console.log("RESULT " + JSON.stringify({ seq, admission, state: row.state, id: row.githubMigrationId,
          failures: getEvents("pending").filter((e) => e.eventType === "failure").length }));
        process.exit(0);
      `,
        50,
        directory,
      ),
    );
    expect(outcome.seq).toEqual(["resume:1:saved-id", "abort:1", "settled:1", "resume:2:saved-id"]);
    expect(outcome.admission).toContain("admission is closed");
    expect(outcome).toMatchObject({ state: "running", id: "saved-id", failures: 0 });
  });
});

test("a reload hands an active Bitbucket-to-GHES exporter to recovery without stopping it", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `
        process.env.GHES_TARGET_URL = "https://ghes.example";
        process.env.GHES_TARGET_ORGS = "target";
        const { __setBitbucketToGhesDependenciesForTests } = await import("./src/lib/server/migrate/executors/bitbucket-to-ghes.ts");
        __setBitbucketToGhesDependenciesForTests({
          getConfig: () => ({ profile: { apiUrl: "https://ghes.example/api/v3", webUrl: "https://ghes.example" } }),
          getSourceConfig: () => ({ authAvailable: true, apiUrl: "https://bitbucket.example/rest/api/1.0" }),
          createWorker: () => ({
            submit: async () => { seq.push("SUBMIT"); return { jobId: "second-export" }; },
            inspect: async (jobId) => { seq.push("inspect:" + jobId); return { jobId, state: "running" }; },
            cancel: async (jobId) => { seq.push("STOP:" + jobId); },
            cleanup: async (jobId) => { seq.push("REMOVE:" + jobId); },
          }),
          createSshClient: () => { throw new Error("appliance must not be contacted"); },
          wait: (_ms, signal) => pendingUntilAborted("wait", signal),
        });
        await startDashboardInstance(options);
        const now = new Date().toISOString();
        const record = { ...base, id: "bitbucket-active", sourceProvider: "bitbucket-server",
          sourceApiUrl: "https://bitbucket.example/rest/api/1.0", targetProfileId: "ghes",
          targetPlatform: "ghes", targetApiUrl: "https://ghes.example/api/v3",
          sourceOrg: "PROJ", sourceRepo: "repo", targetRepo: "repo" };
        insertMigration(record);
        insertGhesImportJob({ id: "job", migrationId: record.id, phase: "exporting",
          exporterJobId: "saved-export", archivePath: null, archiveSha256: null, ghesImportId: null,
          sourceWasArchived: false, failureReason: null, createdAt: now, updatedAt: now });
        recoverOrphans();
        await Bun.sleep(20);
        await startDashboardInstance(options);
        await Bun.sleep(20);
        const row = getMigration(record.id);
        const job = getGhesImportJobByMigrationId(record.id);
        console.log("RESULT " + JSON.stringify({ seq, state: row.state, reason: row.failureReason, phase: job.phase, exporter: job.exporterJobId, failure: job.failureReason }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    const marks = outcome.seq.filter((entry: string) => !entry.endsWith(":wait"));
    // Recovery reconnected to the same saved exporter in both instances; nothing was
    // stopped, removed, resubmitted or marked cancelled.
    expect(marks).toEqual(["inspect:saved-export", "inspect:saved-export"]);
    expect(outcome).toMatchObject({
      state: "running",
      phase: "exporting",
      exporter: "saved-export",
      failure: null,
    });
  });
});

test("a signal that arrives while a reload drains waits for the drain", () => {
  withDirectory((directory) => {
    const result = runChild(
      `
        await startDashboardInstance(options);
        await seedGitHubRun();
        process.on("exit", () => console.log("EXIT " + JSON.stringify(seq)));
        const reloading = startDashboardInstance(options).catch(() => {});
        await Bun.sleep(5);
        process.kill(process.pid, "SIGTERM");
        process.kill(process.pid, "SIGINT");
        await reloading;
        await Bun.sleep(1000);
      `,
      200,
      directory,
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('EXIT ["resume:1:saved-id","abort:1","settled:1"');
  });
});

test("overlapping evaluations serialize instead of racing for the lock", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `
        await Promise.all([1, 2, 3].map(() => startDashboardInstance(options)));
        console.log("RESULT " + JSON.stringify({
          sigterm: process.listenerCount("SIGTERM"), sigint: process.listenerCount("SIGINT") }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    expect(outcome).toEqual({ sigterm: 1, sigint: 1 });
  });
});

test("a reload keeps the lock and the store when a run does not stop", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `
        await startDashboardInstance({ ...options, retireTimeoutMs: 30 });
        const record = { ...base, id: "stuck", sourceProvider: "github", githubMigrationId: "saved-id",
          sourceApiUrl: "https://source.example/api/v3", sourceRepo: "stuck", targetRepo: "stuck" };
        spyOn(getRegisteredMigrationExecutor(record), "resume").mockImplementation(() => new Promise(() => {}));
        insertMigration(record);
        recoverOrphans();
        await Bun.sleep(0);
        let refusal = "";
        try { await startDashboardInstance(options); } catch (e) { refusal = e.message; }
        console.log("RESULT " + JSON.stringify({ refusal, state: getMigration("stuck").state }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    expect(outcome.refusal).toContain("already using data directory");
    expect(outcome.state).toBe("running");
  });
});

// Records the lifecycle steps the instance takes, in order, through the real
// store and lock. Profile draining and migration classification are observed,
// not replaced, unless a scenario makes one of them fail.
const LIFECYCLE = `
  const lockModule = await import("./src/lib/server/core/instance-lock.ts");
  const dbModule = await import("./src/lib/server/core/db.ts");
  const profileService = await import("./src/lib/server/profile/service.ts");
  const startupRecovery = await import("./src/lib/server/migrate/runs/startup-recovery.ts");
  const realAcquire = lockModule.acquireInstanceLock;
  const realClose = dbModule.closeStore;
  const realInit = dbModule.initStore;
  const realDrain = profileService.stopActiveProfileRuns;
  const realRecover = startupRecovery.recoverInterruptedMigrations;
  spyOn(lockModule, "acquireInstanceLock").mockImplementation((directory) => {
    seq.push("acquire");
    const lock = realAcquire(directory);
    return { path: lock.path, release() { seq.push("unlock"); lock.release(); } };
  });
  spyOn(dbModule, "initStore").mockImplementation((...args) => { seq.push("init"); return realInit(...args); });
  spyOn(dbModule, "closeStore").mockImplementation(() => { seq.push("close"); realClose(); });
  spyOn(profileService, "stopActiveProfileRuns").mockImplementation(async () => {
    seq.push("drain");
    return realDrain();
  });
  let failRecovery = false;
  spyOn(startupRecovery, "recoverInterruptedMigrations").mockImplementation((...args) => {
    seq.push("recover");
    if (failRecovery) throw new Error("recovery failed");
    return realRecover(...args);
  });
  const production = { dataDirectory, building: false, dev: false };
  const signals = () => [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
`;
// Startup classifies interrupted migrations twice: once when the migration store
// opens and again in recoverOrphans before runs resume.

test("characterization: a production signal drains, classifies, closes and unlocks once, then exits", () => {
  withDirectory((directory) => {
    const result = runChild(
      `${LIFECYCLE}
        await startDashboardInstance(production);
        const started = [...seq];
        seq.length = 0;
        process.on("exit", (code) => console.log("RESULT " + JSON.stringify({ started, seq, code })));
        process.kill(process.pid, "SIGTERM");
        process.kill(process.pid, "SIGINT");
        await Bun.sleep(2000);
      `,
      10,
      directory,
    );
    const outcome = resultOf(result);
    expect(outcome.started).toEqual(["acquire", "init", "recover", "recover"]);
    expect(outcome.seq).toEqual(["drain", "recover", "close", "unlock"]);
    expect(outcome.code).toBe(0);
  });
});

test("characterization: a failed shutdown recovery still closes and unlocks, then exits 1", () => {
  withDirectory((directory) => {
    const result = runChild(
      `${LIFECYCLE}
        await startDashboardInstance(production);
        seq.length = 0;
        failRecovery = true;
        process.on("exit", (code) => {
          console.log("RESULT " + JSON.stringify({ seq, code }));
          process.exitCode = 0;
        });
        process.kill(process.pid, "SIGTERM");
        await Bun.sleep(2000);
      `,
      10,
      directory,
    );
    const outcome = resultOf(result);
    expect(outcome).toEqual({
      seq: ["drain", "recover", "close", "unlock"],
      code: 1,
    });
  });
});

test("characterization: a reload retires the predecessor before the successor takes the lock", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `${LIFECYCLE}
        await startDashboardInstance(options);
        seq.length = 0;
        await startDashboardInstance(options);
        console.log("RESULT " + JSON.stringify({ seq, signals: signals() }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    // The predecessor drains profiles but leaves migration classification to the
    // successor's recovery; only then does the successor acquire the lock.
    expect(outcome.seq).toEqual([
      "drain",
      "close",
      "unlock",
      "acquire",
      "init",
      "recover",
      "recover",
    ]);
    expect(outcome.signals).toEqual([1, 1]);
  });
});

test("characterization: a production start that fails to initialize unlocks and attaches no signals", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `${LIFECYCLE}
        const { writeFileSync, rmSync } = await import("node:fs");
        writeFileSync(dataDirectory + "/gh-migrate.db", "not a database");
        let failure = "";
        try { await startDashboardInstance(production); } catch (e) { failure = e.message; }
        const failed = { seq: [...seq], signals: signals() };
        rmSync(dataDirectory + "/gh-migrate.db");
        seq.length = 0;
        await startDashboardInstance(production);
        console.log("RESULT " + JSON.stringify({ failure, failed, retried: seq, signals: signals() }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    expect(outcome.failure).not.toBe("");
    expect(outcome.failed).toEqual({
      seq: ["acquire", "init", "close", "unlock"],
      signals: [0, 0],
    });
    expect(outcome.retried).toEqual(["acquire", "init", "recover", "recover"]);
    expect(outcome.signals).toEqual([1, 1]);
  });
});

test("characterization: a development start that fails to initialize forgets its teardown", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `${LIFECYCLE}
        const { writeFileSync, rmSync } = await import("node:fs");
        writeFileSync(dataDirectory + "/gh-migrate.db", "not a database");
        let failure = "";
        try { await startDashboardInstance(options); } catch (e) { failure = e.message; }
        const failed = { seq: [...seq], signals: signals() };
        rmSync(dataDirectory + "/gh-migrate.db");
        seq.length = 0;
        await startDashboardInstance(options);
        console.log("RESULT " + JSON.stringify({ failure, failed, retried: seq, signals: signals() }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    expect(outcome.failure).not.toBe("");
    expect(outcome.failed).toEqual({
      seq: ["acquire", "init", "close", "unlock"],
      signals: [0, 0],
    });
    // The failed instance is not retired again: the next start goes straight to the lock.
    expect(outcome.retried).toEqual(["acquire", "init", "recover", "recover"]);
    expect(outcome.signals).toEqual([1, 1]);
  });
});

test("characterization: a lock held by another process fails the start without touching the store", () => {
  withDirectory((directory) => {
    const outcome = resultOf(
      runChild(
        `${LIFECYCLE}
        const held = realAcquire(dataDirectory);
        let failure = "";
        try { await startDashboardInstance(options); } catch (e) { failure = e.message; }
        const failed = [...seq];
        held.release();
        await startDashboardInstance(options);
        console.log("RESULT " + JSON.stringify({ failure, failed, signals: signals() }));
        process.exit(0);
      `,
        10,
        directory,
      ),
    );
    expect(outcome.failure).toContain("already using data directory");
    expect(outcome.failed).toEqual(["acquire"]);
    expect(outcome.signals).toEqual([1, 1]);
  });
});
