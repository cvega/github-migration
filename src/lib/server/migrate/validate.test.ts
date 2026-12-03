import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import {
  determineAuthModeFromRequest,
  migrationTlsPolicyError,
  restartValidationInput,
  serializeRequestOptions,
  validateMigrationTargetSelection,
} from "./validate";

describe("migration request validation", () => {
  test("validates provider and target compatibility", () => {
    expect(validateMigrationTargetSelection({ sourceProvider: "github" })).toBeNull();
    expect(
      validateMigrationTargetSelection({ sourceProvider: "github", targetProfileId: "missing" }),
    ).toBe("Target profile is not configured");
  });

  test("persists restart-safe options without credentials", () => {
    const input = {
      targetToken: "target-secret",
      sourceRepo: "acme/widget",
      targetOrg: "acme-cloud",
      skipReleases: true,
    };
    const serialized = serializeRequestOptions(input);
    expect(serialized).not.toContain("secret");
    expect(JSON.parse(serialized)).toEqual({
      sourceRepo: "acme/widget",
      targetOrg: "acme-cloud",
      skipReleases: true,
    });
  });

  test("reconstructs authoritative identity for restart validation", () => {
    const migration = {
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example/api/v4",
      sourceOrg: "group/subgroup",
      sourceRepo: "widget",
      targetOrg: "acme-cloud",
      targetProfileId: "ghec",
      targetPlatform: "ghec",
    } as Migration;
    expect(restartValidationInput(migration, {})).toEqual({
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example/api/v4",
      sourceRepo: "group/subgroup/widget",
      targetOrg: "acme-cloud",
      targetProfileId: "ghec",
      targetPlatform: "ghec",
    });
  });
});

describe("provider rules in migration validation", () => {
  const KEYS = [
    "GITHUB_SOURCE_TOKEN",
    "GHEC_TARGET_TOKEN",
    "GITHUB_SOURCE_APP_ID",
    "GITHUB_SOURCE_APP_PRIVATE_KEY",
    "GITHUB_SOURCE_APP_INSTALLATION_ID",
    "GHEC_TARGET_APP_ID",
    "GHEC_TARGET_APP_PRIVATE_KEY",
    "GHEC_TARGET_APP_INSTALLATION_ID",
  ];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  test.each(["gitlab", "bitbucket-server"] as const)(
    "%s rejects the source TLS override before resolving a URL",
    (sourceProvider) => {
      expect(migrationTlsPolicyError({ sourceProvider, noSslVerify: true })).toBe(
        "Source TLS override requires a GitHub source",
      );
      expect(migrationTlsPolicyError({ sourceProvider, noSslVerify: false })).toBeNull();
    },
  );

  test.each(["gitlab", "bitbucket-server"] as const)(
    "%s needs only target credentials from the server",
    (sourceProvider) => {
      process.env.GHEC_TARGET_TOKEN = "target";
      expect(
        determineAuthModeFromRequest({ sourceProvider, sourceRepo: "a/b", targetOrg: "t" }),
      ).toBe("env-pat");
    },
  );

  test("GitHub records the configured target authentication method", () => {
    const request = { sourceRepo: "a/b", targetOrg: "t" };
    process.env.GHEC_TARGET_TOKEN = "target";

    expect(determineAuthModeFromRequest(request)).toBe("env-pat");
    process.env.GHEC_TARGET_APP_ID = "1";
    process.env.GHEC_TARGET_APP_INSTALLATION_ID = "2";
    process.env.GHEC_TARGET_APP_PRIVATE_KEY = "fixture-key";
    expect(determineAuthModeFromRequest(request)).toBe("env-app");
  });
});
