import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function startAnalyzer(env: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "gh-migrate-analyzer-start-"));
  try {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", `${import.meta.dir}/profile-analyzer.ts`],
      {
        env: { DATA_DIR: root, ANALYSIS_DIR: root, ANALYSIS_RUN_ONCE: "true", ...env },
        timeout: 10_000,
      },
    );
    return {
      exitCode: result.exitCode,
      output: result.stdout.toString() + result.stderr.toString(),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("starts with current setting names", () => {
  const result = startAnalyzer({ GITHUB_CLOUD_SOURCE_TOKEN: "current-setting-sentinel" });
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).toContain("[profile-analyzer] No queued jobs");
});

test("ignores removed settings at startup", () => {
  const result = startAnalyzer({
    BITBUCKET_SERVER_PASSWORD: "removed-setting-sentinel",
    GITHUB_ALLOW_CREDENTIAL_OVERRIDE: "removed-setting-sentinel",
    BITBUCKET_SOURCE_EDITION: "removed-setting-sentinel",
  });
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).toContain("[profile-analyzer] No queued jobs");
  expect(result.output).not.toContain("removed-setting-sentinel");
});

test("rejects a hosted source in the self-hosted block before opening the queue", () => {
  const result = startAnalyzer({ GITHUB_SOURCE_TOKEN: "old-cloud-token" });
  expect(result.exitCode).not.toBe(0);
  expect(result.output).toContain("GitHub.com now uses GITHUB_CLOUD_SOURCE_*");
  expect(result.output).not.toContain("old-cloud-token");
  expect(result.output).not.toContain("No queued jobs");
});
