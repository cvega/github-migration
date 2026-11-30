import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { closeStore, initStore } from "$lib/server/core/db";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { insertGhesImportJob } from "$lib/server/migrate/database/import-jobs";
import { insertMigration } from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { discoverConflicts } from "./ghes-discovery";

const keys = [
  "GHES_TARGET_API_URL",
  "GHES_TARGET_ORG",
  "GHES_TARGET_ADMIN_USERNAME",
  "GHES_TARGET_ADMIN_PAT",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const api = "https://ghes.example.com/api/v3";

beforeEach(() => {
  initStore(":memory:", [migrateStore]);
  process.env.GHES_TARGET_API_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORG = "server-org";
  // Inert placeholders: the SSH client is stubbed, so nothing connects.
  process.env.GHES_TARGET_ADMIN_USERNAME = "inert-admin";
  process.env.GHES_TARGET_ADMIN_PAT = "inert-placeholder";
  process.env.GHES_TARGET_SSH_PRIVATE_KEY = "-----BEGIN INERT PLACEHOLDER-----";
  process.env.GHES_TARGET_SSH_HOST_KEY_SHA256 = "SHA256:inert";
});
afterEach(() => {
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function failedMigration(): Migration {
  return {
    id: "discover-failed",
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
    targetProfileId: "ghes",
    targetPlatform: "ghes",
    targetApiUrl: api,
    sourceOrg: "group",
    sourceRepo: "project",
    targetOrg: "server-org",
    targetRepo: "project",
    state: "failed",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date().toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: "env-pat",
    requestOptions: "{}",
  };
}

test("manual discovery records exact keys and names rejected URLs by safe display only", async () => {
  const migration = failedMigration();
  insertMigration(migration);
  const now = new Date().toISOString();
  insertGhesImportJob({
    id: "discover-job",
    migrationId: migration.id,
    phase: "mapping",
    exporterJobId: null,
    archivePath: null,
    archiveSha256: null,
    ghesImportId: "fixture-guid",
    sourceWasArchived: null,
    failureReason: null,
    createdAt: now,
    updatedAt: now,
  });
  const stubs = [
    spyOn(GhesSshClient.prototype, "connect").mockResolvedValue(undefined),
    spyOn(GhesSshClient.prototype, "disconnect").mockReturnValue(undefined),
    spyOn(GhesSshClient.prototype, "conflicts").mockResolvedValue({
      stdout:
        "model_name,source_url,target_url,recommended_action\n" +
        "user,https://gitlab.example/users/jsmith?private_token=inert-token,,map\n" +
        "user,https://inert-user:inert-secret@gitlab.example/users/other?private_token=inert-token,,map\n" +
        "team,https://gitlab.example/groups/project_admin_access,,merge\n" +
        "user,ftp://inert-host/users/other,,map\n",
      stderr: "",
    }),
  ];
  try {
    const form = new FormData();
    form.set("target", "ghes");
    form.set("organization", "server-org");
    form.set("migrationId", migration.id);

    const result = await discoverConflicts(form);
    expect(result).toEqual({
      success:
        "Found 1 GHES user and 1 team conflict(s). 2 reported URL(s) could not be recorded: " +
        "gitlab.example/users/other (unrecognized identity URL); unrecognized identity URL.",
    });
    expect(JSON.stringify(result)).not.toContain("inert");
    // The exact reported URL is the key, its query included; it stays in SQLite.
    expect(listIdentityMappings(api, "server-org")).toMatchObject([
      {
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: "https://gitlab.example/users/jsmith?private_token=inert-token",
      },
      {
        sourceKind: "ghe-migrator:gitlab:team",
        sourceIdentity: "https://gitlab.example/groups/project_admin_access",
      },
    ]);
    expect(JSON.stringify(listIdentityMappings(api, "server-org"))).not.toMatch(
      /inert-(secret|user|host)/,
    );
  } finally {
    for (const stub of stubs) stub.mockRestore();
  }
});
