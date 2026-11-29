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
