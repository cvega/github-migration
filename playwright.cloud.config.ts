import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

const server = base.webServer;
if (!server || Array.isArray(server)) throw new Error("Expected the fixture application server");

export default defineConfig({
  ...base,
  testMatch: "**/*.cloud.ts",
  webServer: {
    ...server,
    command: server.command.replace(
      "exec bun",
      "exec bun --preload ./scripts/fixtures/archive-account.ts",
    ),
    env: {
      ...server.env,
      GITHUB_CLOUD_SOURCE_TOKEN: "fixture",
      GITLAB_CLOUD_SOURCE_TOKEN: "fixture",
      GITLAB_SOURCE_TOKEN: "fixture",
      BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
      GITHUB_CLOUD_SOURCE_ORGS: "test-source-org",
      GHEC_TARGET_APP_ID: "1",
      GHEC_TARGET_APP_INSTALLATION_ID: "2",
      GHEC_TARGET_APP_PRIVATE_KEY: "offline-fixture",
      BITBUCKET_SOURCE_SSH_USERNAME: "fixture",
      BITBUCKET_SOURCE_SSH_PRIVATE_KEY: "offline-fixture",
      BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256: "fixture-fingerprint",
      BITBUCKET_EXPORTER_IMAGE: "offline/bbs-exporter",
      EXPORTER_ARCHIVE_VOLUME: "offline-archives",
      ARCHIVE_DIR: "/tmp",
      GHES_TARGET_USERNAME: "fixture-admin",
      GHES_TARGET_TOKEN: "fixture-ghes-token",
      GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN OFFLINE FIXTURE-----",
      GHES_TARGET_SSH_HOST_KEY_SHA256: "fixture-fingerprint",
      BITBUCKET_CLOUD_SOURCE_TOKEN: "cloud",
      BITBUCKET_CLOUD_SOURCE_WORKSPACE: "",
    },
  },
  projects: base.projects?.filter((project) => project.name !== "scoped-dashboard"),
});
