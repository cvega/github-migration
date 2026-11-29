import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const startHook = `
  import { mock } from "bun:test";
  mock.module("$app/env", () => ({ building: false, dev: true }));
  await import("./src/hooks.server.ts");
`;

test.each([
  {
    mode: "explicit opt-in in development",
    authEnv: { GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true" },
    warning:
      "[hooks] Unauthenticated mode explicitly enabled; anyone who can reach the app has operator access.",
  },
  {
    mode: "development fallback",
    authEnv: {},
    warning:
      "[hooks] Development fallback to unauthenticated mode: no bootstrap credentials were found (GH_MIGRATE_USER and GH_MIGRATE_PASS) and GH_MIGRATE_ALLOW_UNAUTHENTICATED is unset. Anyone who can reach the app has operator access.",
  },
])("emits the startup warning for $mode", ({ authEnv, warning }) => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-test-"));
  try {
    // The hook runs once per process and holds the data directory lock until shutdown.
    const result = Bun.spawnSync([process.execPath, "--no-env-file", "-e", startHook], {
      env: { DATA_DIR: dataDirectory, ...authEnv },
      timeout: 5_000,
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(0);
    expect(stderr.split(/\r?\n/).filter((line) => line.startsWith("[hooks] "))).toEqual([warning]);
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

function runHookScript(script: string, env: Record<string, string>) {
  return Bun.spawnSync([process.execPath, "--no-env-file", "-e", script], { env, timeout: 10_000 });
}

test("a same-process re-evaluation retires the previous instance before initializing", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-reload-"));
  try {
    const script = `
      import { mock } from "bun:test";
      mock.module("$app/env", () => ({ building: false, dev: true }));
      const intervals = new Set();
      const realSet = globalThis.setInterval;
      const realClear = globalThis.clearInterval;
      globalThis.setInterval = (...args) => { const t = realSet(...args); intervals.add(t); return t; };
      globalThis.clearInterval = (t) => { intervals.delete(t); realClear(t); };
      await import("./src/hooks.server.ts?load=1");
      await import("./src/hooks.server.ts?load=2");
      console.log("RESULT " + JSON.stringify({
        intervals: intervals.size,
        sigterm: process.listenerCount("SIGTERM"),
        sigint: process.listenerCount("SIGINT"),
      }));
    `;
    const result = runHookScript(script, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(0);
    expect(result.stdout.toString()).toContain('RESULT {"intervals":1,"sigterm":1,"sigint":1}');
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("a different process is still refused while the hook holds the data directory", async () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-exclusion-"));
  const holder = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { mock } from "bun:test";
       mock.module("$app/env", () => ({ building: false, dev: true }));
       await import("./src/hooks.server.ts?load=1");
       await import("./src/hooks.server.ts?load=2");
       console.log("HELD");
       setInterval(() => {}, 1000);`,
    ],
    {
      env: { DATA_DIR: dataDirectory, GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const reader = holder.stdout.getReader();
    let output = "";
    const deadline = Date.now() + 8_000;
    while (!output.includes("HELD") && Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    expect(output).toContain("HELD");
    reader.releaseLock();

    const second = runHookScript(startHook, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
    });
    expect(second.exitCode).not.toBe(0);
    expect(second.stderr.toString()).toContain("already using data directory");
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

// Seeds a checkpointed environment-auth migration whose resume stays pending
// until its signal aborts, then loads the hook module as the successor.
const pendingMigrationPrelude = `
  import { mock, spyOn } from "bun:test";
  mock.module("$app/env", () => ({ building: false, dev: true }));
  const seq = [];
  await import("./src/hooks.server.ts?load=1");
  const { getRegisteredMigrationExecutor } = await import("./src/lib/server/migrate/executors/registry.ts");
  const { insertMigration, getMigration } = await import("./src/lib/server/migrate/database/migrations.ts");
  const { getEvents } = await import("./src/lib/server/migrate/database/events.ts");
  const { recoverOrphans } = await import("./src/lib/server/migrate/manager.ts");
  const record = {
    id: "pending", batchId: null, githubMigrationId: "saved-id", sourceProvider: "github",
    sourceApiUrl: "https://source.example/api/v3", targetProfileId: "ghec", targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com", sourceOrg: "source", sourceRepo: "pending",
    targetOrg: "target", targetRepo: "pending", state: "running", failureReason: null,
    migrationLogUrl: null, warningsCount: 0, sourceCounts: null, targetCounts: null,
    sourceSizeKb: null, startedAt: new Date().toISOString(), completedAt: null,
    elapsedSeconds: null, authMode: "env-pat", requestOptions: "{}",
  };
  const executor = getRegisteredMigrationExecutor(record);
  let resumes = 0;
  spyOn(executor, "run").mockImplementation(async () => { seq.push("SUBMIT"); throw new Error("unexpected submission"); });
  spyOn(executor, "resume").mockImplementation((m, emit, signal) => {
    const n = ++resumes;
    seq.push("resume:" + n + ":" + m.githubMigrationId);
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      seq.push("abort:" + n);
      emit({ migrationId: m.id, eventType: "failure", phase: "FAILED", payload: { error: "unwinding" }, createdAt: new Date().toISOString() });
      setTimeout(() => { seq.push("settled:" + n); reject(new Error("aborted")); }, SETTLE_MS);
    }));
  });
  insertMigration(record);
  recoverOrphans();
  await Bun.sleep(0);
`;

test("a reload settles pending migration runs before the successor recovers or takes the lock", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-pending-"));
  try {
    const script = `
      const SETTLE_MS = 50;
      ${pendingMigrationPrelude}
      let admissionError = "";
      const { start } = await import("./src/lib/server/migrate/manager.ts");
      const loading = import("./src/hooks.server.ts?load=2");
      await Bun.sleep(5);
      try { start({ sourceRepo: "org/late", targetOrg: "dest", targetToken: "x" }); } catch (e) { admissionError = e.message; }
      await loading;
      await Bun.sleep(0);
      const row = getMigration("pending");
      console.log("RESULT " + JSON.stringify({
        seq, admissionError, state: row.state, id: row.githubMigrationId,
        failureEvents: getEvents("pending").filter((e) => e.eventType === "failure").length,
      }));
      process.exit(0);
    `;
    const result = runHookScript(script, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
      GH_SOURCE_API_URL: "https://source.example/api/v3",
    });
    const stdout = result.stdout.toString();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const outcome = JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + 7));
    expect(outcome.seq).toEqual(["resume:1:saved-id", "abort:1", "settled:1", "resume:2:saved-id"]);
    expect(outcome.admissionError).toContain("admission is closed");
    expect(outcome).toMatchObject({ state: "running", id: "saved-id", failureEvents: 0 });
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("repeated shutdown signals wait for the drain instead of bypassing it", async () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-signals-"));
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `const SETTLE_MS = 400;
       ${pendingMigrationPrelude}
       console.log("READY");
       setInterval(() => {}, 1000);
       process.on("exit", () => console.log("EXIT " + JSON.stringify(seq)));`,
    ],
    {
      env: {
        DATA_DIR: dataDirectory,
        GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
        GH_SOURCE_API_URL: "https://source.example/api/v3",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    const reader = child.stdout.getReader();
    let output = "";
    const deadline = Date.now() + 8_000;
    while (!output.includes("READY") && Date.now() < deadline) {
      const { done, value } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    expect(output).toContain("READY");
    child.kill("SIGTERM");
    await Bun.sleep(100);
    child.kill("SIGTERM");
    child.kill("SIGINT");
    const rest = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        output += new TextDecoder().decode(value);
      }
    })();
    const code = await Promise.race([
      child.exited,
      Bun.sleep(8_000).then(() => {
        throw new Error("shutdown did not finish");
      }),
    ]);
    await rest;
    expect(code).toBe(0);
    expect(output).toContain('EXIT ["resume:1:saved-id","abort:1","settled:1"]');
    expect(output.match(/\[db\] Database closed/g)).toHaveLength(1);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("overlapping evaluations serialize instead of racing for the lock", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-overlap-"));
  try {
    const script = `
      import { mock } from "bun:test";
      mock.module("$app/env", () => ({ building: false, dev: true }));
      await Promise.all([1, 2, 3].map((n) => import("./src/hooks.server.ts?load=" + n)));
      console.log("RESULT " + JSON.stringify({
        sigterm: process.listenerCount("SIGTERM"),
        sigint: process.listenerCount("SIGINT"),
      }));
    `;
    const result = runHookScript(script, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('RESULT {"sigterm":1,"sigint":1}');
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});
