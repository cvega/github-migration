/**
 * Test preload: stub SvelteKit virtual modules that aren't available outside
 * the Vite/SvelteKit runtime so server modules can be unit-tested under
 * `bun test`. Registered before any test file is evaluated.
 */
import { mock } from "bun:test";

mock.module("$app/env", () => ({
  browser: false,
  building: false,
  dev: false,
  version: "",
}));

const LOCAL_CONFIGURATION_KEYS = [
  "GH_MIGRATE_ALLOW_UNAUTHENTICATED",
  "GITHUB_ALLOW_CREDENTIAL_OVERRIDE",
  "GITHUB_SOURCE_URL",
  "GITHUB_SOURCE_ORGS",
  "GITHUB_SOURCE_TOKEN",
  "GITHUB_SOURCE_APP_ID",
  "GITHUB_SOURCE_APP_PRIVATE_KEY",
  "GITHUB_SOURCE_APP_INSTALLATION_ID",
  "GHEC_TARGET_URL",
  "GHEC_TARGET_ORGS",
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
  "GITLAB_SOURCE_URL",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_GROUPS",
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_PROJECTS",
  "BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP",
  "BITBUCKET_SOURCE_SSH_HOST",
  "BITBUCKET_SOURCE_SSH_PORT",
  "BITBUCKET_SOURCE_SSH_USERNAME",
  "BITBUCKET_SOURCE_SSH_PRIVATE_KEY",
  "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
  "BITBUCKET_SOURCE_SHARED_HOME",
  "ARCHIVE_DIR",
  "EXPORTER_MEMORY",
  "EXPORTER_CPUS",
  "EXPORTER_PIDS_LIMIT",
  "EXPORTER_TMPFS_SIZE",
] as const;

for (const key of LOCAL_CONFIGURATION_KEYS) delete process.env[key];

const [{ createMigrationSourceRuntime }, { configureMigrationSourceRuntime }] = await Promise.all([
  import("$lib/server/application/adapters/source-runtime"),
  import("$lib/server/migrate/ports/source-runtime"),
]);
configureMigrationSourceRuntime(createMigrationSourceRuntime());

// Stable bootstrap credentials for tests that initialize application authentication.
process.env.GH_MIGRATE_USER = "ci-test-admin";
process.env.GH_MIGRATE_PASS = "ci-test-pass-7f3a9c";
