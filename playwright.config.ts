import process from "node:process";
import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("E2E_PORT must be an integer between 1 and 65535");
}
const host = "[::1]";
const authState = ".e2e-data/auth-state.json";
const isCI = process.env.CI !== undefined;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  reporter: isCI ? "github" : "list",
  use: {
    baseURL: `http://${host}:${port}`,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "setup",
      testMatch: "**/auth.setup.ts",
    },
    {
      name: "chromium",
      testIgnore: "**/scoped-dashboard.e2e.ts",
      dependencies: ["setup"],
      use: { ...devices["Desktop Chrome"], storageState: authState },
    },
    {
      name: "scoped-dashboard",
      testMatch: "**/scoped-dashboard.e2e.ts",
      dependencies: ["chromium"],
      use: { ...devices["Desktop Chrome"], storageState: authState },
    },
  ],
  webServer: {
    command: `bun --no-env-file scripts/fixtures/seed-e2e.ts && exec bun --no-env-file ./node_modules/.bin/vite dev --host ::1 --port ${port}`,
    env: {
      DATA_DIR: ".e2e-data",
      GH_MIGRATE_USER: "e2e-admin",
      GH_MIGRATE_PASS: "e2e-bootstrap-password",
      GH_MIGRATE_ALLOW_UNAUTHENTICATED: "false",
      GITHUB_SOURCE_URL: "https://github.example.invalid/api/v3",
      GITHUB_SOURCE_TOKEN: "fixture-source",
      GHEC_TARGET_TOKEN: "",
      GITHUB_SOURCE_ORGS: "test-source-org",
      GHEC_TARGET_ORGS: "test-target-org,alternate-org,archive-org",
      GITLAB_SOURCE_URL: "https://gitlab.example.com/api/v4",
      GITLAB_SOURCE_TOKEN: "",
      GITLAB_SOURCE_GROUPS: "",
      // A second edition with incomplete credentials exercises Setup’s per-connection blockers.
      BITBUCKET_CLOUD_SOURCE_USERNAME: "fixture@example.invalid",
      BITBUCKET_SOURCE_URL: "https://bitbucket.invalid",
      BITBUCKET_SOURCE_USERNAME: "fixture",
      BITBUCKET_SOURCE_TOKEN: "fixture",
      BITBUCKET_SOURCE_PROJECTS: "",
      // A GHES target with no credentials, so Mappings can list GHES decisions offline.
      GHES_TARGET_ID: "enterprise",
      GHES_TARGET_URL: "https://ghes.example/api/v3",
      GHES_TARGET_ORGS: "bitbucket-migration-test",
      PLAYWRIGHT_TEST: "1",
    },
    url: `http://${host}:${port}`,
    reuseExistingServer: false,
  },
});
