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
