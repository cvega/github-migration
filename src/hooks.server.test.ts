import { Database } from "bun:sqlite";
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

test("refuses to start while a renamed setting is set, naming it without its value", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-renamed-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "./node_modules/vite/bin/vite.js", "dev", "--port", "0"],
      {
        env: {
          DATA_DIR: dataDirectory,
          GITHUB_ALLOW_CREDENTIAL_OVERRIDE: "renamed-setting-sentinel",
        },
        timeout: 10000,
      },
    );
    const stderr = result.stderr.toString();
    expect(result.exitCode).toBe(1);
    expect(stderr).toContain("GITHUB_ALLOW_CREDENTIAL_OVERRIDE was removed; delete it from .env.");
    expect(stderr).not.toContain("renamed-setting-sentinel");
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("outside a development reload a second evaluation never retires the first", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-production-"));
  try {
    const script = `
      import { mock } from "bun:test";
      mock.module("$app/env", () => ({ building: false, dev: true }));
      await import("./src/hooks.server.ts?load=1");
      let refused = "";
      try { await import("./src/hooks.server.ts?load=2"); } catch (error) { refused = error.message; }
      console.log("RESULT " + JSON.stringify({
        refused,
        sigterm: process.listenerCount("SIGTERM"),
        sigint: process.listenerCount("SIGINT"),
      }));
      process.exit(0);
    `;
    const result = runHookScript(script, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const stdout = result.stdout.toString();
    const outcome = JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + 7));
    expect(outcome.refused).toContain("already using data directory");
    expect(outcome).toMatchObject({ sigterm: 1, sigint: 1 });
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

test("production shutdown leaves a running migration untouched and ignores repeated signals", async () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-shutdown-"));
  const script = `
    import { mock, spyOn } from "bun:test";
    mock.module("$app/env", () => ({ building: false, dev: true }));
    await import("./src/hooks.server.ts");
    const { getRegisteredMigrationExecutor } = await import("./src/lib/server/migrate/executors/registry.ts");
    const { insertSavedMigration: insertMigration } = await import("./src/lib/server/migrate/database/saved-destination.fixture.ts");
    const { recoverOrphans } = await import("./src/lib/server/migrate/manager.ts");
    const record = {
      id: "running", batchId: null, githubMigrationId: "saved-id", sourceProvider: "github",
      sourceApiUrl: "https://source.example/api/v3", targetProfileId: "ghec", targetPlatform: "ghec",
      targetApiUrl: "https://api.github.com", sourceOrg: "source", sourceRepo: "running",
      targetOrg: "target", targetRepo: "running", state: "running", failureReason: null,
      migrationLogUrl: null, warningsCount: 0, sourceCounts: null, targetCounts: null,
      sourceSizeKb: null, startedAt: new Date().toISOString(), completedAt: null,
      elapsedSeconds: null, authMode: "env-pat", requestOptions: "{}",
    };
    let aborted = false;
    spyOn(getRegisteredMigrationExecutor(record), "resume").mockImplementation((_m, _emit, signal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return new Promise(() => {});
    });
    insertMigration(record);
    recoverOrphans();
    await Bun.sleep(0);
    process.on("exit", () => console.log("EXIT " + JSON.stringify({ aborted })));
    console.log("READY");
    setInterval(() => {}, 1000);
  `;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
    env: {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
      GITHUB_SOURCE_URL: "https://source.example/api/v3",
      GITHUB_SOURCE_TOKEN: "fixture",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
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
    child.kill("SIGINT");
    expect(await child.exited).toBe(0);
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    expect(output).toContain('EXIT {"aborted":false}');
    const database = new Database(join(dataDirectory, "gh-migrate.db"), { readonly: true });
    try {
      expect(
        database
          .query("SELECT state, github_migration_id FROM migrations WHERE id = 'running'")
          .get(),
      ).toEqual({ state: "running", github_migration_id: "saved-id" });
    } finally {
      database.close();
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test("unexpected errors reach the client only as a reference and never log provider text", () => {
  const dataDirectory = mkdtempSync(join(tmpdir(), "gh-migrate-hook-error-"));
  try {
    const script = `
      import { mock } from "bun:test";
      mock.module("$app/env", () => ({ building: false, dev: true }));
      const { handleError } = await import("./src/hooks.server.ts");
      const event = { request: { method: "POST" }, url: new URL("http://local/api/migrate") };
      const unexpected = await handleError({
        error: new Error("provider said ghp_inertFixture0123456789abcdefghijkl"),
        event,
        kind: "unknown",
      });
      const expected = await handleError({ error: new Error("x"), event, kind: "request" });
      const { KnownFailure } = await import("./src/lib/server/core/known-failure.ts");
      const known = await handleError({
        error: KnownFailure.filesystemMissing("ARCHIVE_DIR"),
        event,
        kind: "unknown",
      });
      const spoof = Object.assign(Object.create(KnownFailure.prototype), {
        code: "permission",
        message: "provider said ghp_inertFixture0123456789abcdefghijkl",
      });
      const spoofed = await handleError({ error: spoof, event, kind: "unknown" });
      console.log(
        "RESULT " + JSON.stringify({ unexpected, expected: expected ?? null, known, spoofed }),
      );
      process.exit(0);
    `;
    const result = runHookScript(script, {
      DATA_DIR: dataDirectory,
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "true",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const stdout = result.stdout.toString();
    const outcome = JSON.parse(stdout.slice(stdout.indexOf("RESULT ") + 7));
    expect(outcome.expected).toBeNull();
    expect(outcome.unexpected.message).toMatch(/^Internal error \(ref: [0-9a-f]{8}\)$/);
    expect(outcome.unexpected.code).toBe(outcome.unexpected.message.slice(-9, -1));
    expect(outcome.known.message).toMatch(
      /^The path configured in ARCHIVE_DIR does not exist \(ref: [0-9a-f]{8}\)$/,
    );
    expect(outcome.spoofed.message).toMatch(/^Internal error \(ref: [0-9a-f]{8}\)$/);
    const log = result.stderr.toString();
    expect(log).toMatch(/\[error [0-9a-f]{8}\] POST \/api\/migrate Error\n/);
    expect(log).not.toContain("ghp_inert");
    expect(stdout).not.toContain("ghp_inert");
  } finally {
    rmSync(dataDirectory, { recursive: true, force: true });
  }
});
