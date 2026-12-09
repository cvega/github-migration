import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Client } from "ssh2";
import type { Migration } from "$lib/migrate/types";
import { closeStore, initStore } from "$lib/server/core/db";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { insertGhesImportJob } from "$lib/server/migrate/database/import-jobs";
import { insertMigration } from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import {
  byteChannel,
  bytesOf,
  INVALID_UTF8,
  MULTIBYTE_SPLITS,
  splitAt,
  utf8,
} from "$lib/server/migrate/ghes/ssh-bytes.fixture";
import { mappingKey } from "$lib/source/mapping-key";
import { discoverConflicts } from "./ghes-discovery";

const keys = [
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHES_TARGET_USERNAME",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const api = "https://ghes.example.com/api/v3";

beforeEach(() => {
  initStore(":memory:", [migrateStore]);
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORGS = "server-org";
  // Inert placeholders: the SSH client is stubbed, so nothing connects.
  process.env.GHES_TARGET_USERNAME = "inert-admin";
  process.env.GHES_TARGET_TOKEN = "inert-placeholder";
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
    sourceProvider: "bitbucket-server",
    sourceApiUrl: "https://bitbucket.example/rest/api/1.0",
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

function insertFailedImport(migration = failedMigration()): Migration {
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
  return migration;
}

/** Runs manual discovery against a stubbed `ghe-migrator conflicts` output. */
async function discoverWith(stdout: string) {
  const migration = insertFailedImport();
  const stubs = [
    spyOn(GhesSshClient.prototype, "connect").mockResolvedValue(undefined),
    spyOn(GhesSshClient.prototype, "disconnect").mockReturnValue(undefined),
    spyOn(GhesSshClient.prototype, "conflicts").mockResolvedValue({
      stdout,
      stderr: "",
    }),
  ];
  try {
    const form = new FormData();
    form.set("target", "ghes");
    form.set("organization", "server-org");
    form.set("migrationId", migration.id);
    return await discoverConflicts(form);
  } finally {
    for (const stub of stubs) stub.mockRestore();
  }
}

test("GitLab decisions are made before launch without connecting to a failed import", async () => {
  const migration = insertFailedImport({
    ...failedMigration(),
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
  });
  using connect = spyOn(GhesSshClient.prototype, "connect").mockResolvedValue(undefined);
  const form = new FormData();
  form.set("target", "ghes");
  form.set("organization", migration.targetOrg);
  form.set("migrationId", migration.id);
  expect(await discoverConflicts(form)).toMatchObject({ status: 400 });
  expect(connect).not.toHaveBeenCalled();
});

const header = "model_name,source_url,target_url,recommended_action\n";

test("manual discovery records exact keys and names rejected URLs by safe display only", async () => {
  const result = await discoverWith(
    header +
      "user,https://bitbucket.example/users/jsmith?private_token=inert-token,,map\n" +
      "user,https://inert-user:inert-secret@bitbucket.example/users/other?private_token=inert-token,,map\n" +
      "team,https://bitbucket.example/admin/groups/view?name=project_admin_access#PROJ,,merge\n" +
      "user,ftp://inert-host/users/other,,map\n",
  );
  expect(result).toEqual({
    success: "Found 0 GHES user and 1 team conflict(s). 3 reported URL(s) could not be recorded.",
  });
  expect(JSON.stringify(result)).not.toContain("inert");
  // The exact reported URL is the key, its query included; it stays in SQLite.
  expect(listIdentityMappings(api, "server-org")).toMatchObject([
    {
      sourceKind: "ghe-migrator:bitbucket-server:team",
      sourceIdentity: mappingKey("https://bitbucket.example/rest/api/1.0", "project_admin_access"),
    },
  ]);
  expect(JSON.stringify(listIdentityMappings(api, "server-org"))).not.toMatch(
    /inert-(secret|user|host)/,
  );
});

test("manual discovery records case, explicit-port and encoding variants as separate keys", async () => {
  const variants = [
    "https://bitbucket.example/users/jsmith",
    "https://Bitbucket.example/users/jsmith",
    "https://bitbucket.example/users/JSmith",
    "https://bitbucket.example:443/users/jsmith",
    "https://bitbucket.example/users/j%73mith",
    "HTTPS://bitbucket.example/users/jsmith",
  ];
  const result = await discoverWith(header + variants.map((url) => `user,${url},,map\n`).join(""));
  expect(result).toEqual({
    success: "Found 2 GHES user and 0 team conflict(s). 3 reported URL(s) could not be recorded.",
  });
  expect(
    listIdentityMappings(api, "server-org")
      .map((mapping) => mapping.sourceIdentity)
      .sort(),
  ).toEqual(
    ["jsmith", "JSmith"]
      .map((name) => mappingKey("https://bitbucket.example/rest/api/1.0", name))
      .sort(),
  );
});

test.each([
  [
    "a leading space",
    " https://bitbucket.example/users/jsmith?private_token=inert-token",
    "unrecognized identity",
    "whitespace at the start or end",
  ],
  [
    "a trailing space",
    '"https://bitbucket.example/users/jsmith "',
    // The raw text is never trimmed to recognize it.
    "unrecognized identity",
    "whitespace at the start or end",
  ],
  [
    "a trailing tab",
    '"https://bitbucket.example/users/jsmith?private_token=inert-token\t"',
    "unrecognized identity",
    "control characters",
  ],
  [
    "an embedded control",
    '"https://bitbucket.example/users/js\u0000mith?private_token=inert-token"',
    "unrecognized identity",
    "control characters",
  ],
])(
  "manual discovery refuses a source URL with %s, names the row safely and records nothing",
  async (_name, field, display, defect) => {
    const result = await discoverWith(
      `${header}team,https://bitbucket.example/admin/groups/view?name=ok#PROJ,,merge\nuser,${field},,map\n`,
    );
    expect(result).toMatchObject({
      status: 502,
      data: {
        error: `Nothing was recorded. Malformed ghe-migrator conflicts record 2 for user ${display}: source_url has ${defect}.`,
      },
    });
    expect(JSON.stringify(result)).not.toContain("inert-token");
    expect(listIdentityMappings(api, "server-org")).toEqual([]);
  },
);

/**
 * Runs manual discovery with the real SSH client over an offline ssh2 stand-in
 * that answers `ghe-migrator conflicts` with exactly these byte chunks.
 */
async function discoverOverBytes(stdout: Uint8Array[]) {
  const migration = insertFailedImport();
  const stubs = [
    spyOn(Client.prototype, "connect").mockImplementation(function (this: Client) {
      queueMicrotask(() => this.emit("ready"));
      return this;
    }),
    spyOn(Client.prototype, "exec").mockImplementation(function (
      this: Client,
      _command: string,
      callback: unknown,
    ) {
      (callback as (error: null, channel: unknown) => void)(null, byteChannel({ stdout }));
      return this;
    } as never),
    spyOn(Client.prototype, "end").mockReturnValue(undefined as never),
  ];
  try {
    const form = new FormData();
    form.set("target", "ghes");
    form.set("organization", "server-org");
    form.set("migrationId", migration.id);
    return await discoverConflicts(form);
  } finally {
    for (const stub of stubs) stub.mockRestore();
  }
}

test.each(MULTIBYTE_SPLITS)(
  "manual discovery records a URL with %s split after byte %i as the exact key",
  async (char, offset) => {
    const prefix = `${header}user,https://bitbucket.example/users/j`;
    const user = `https://bitbucket.example/users/j${char}rg`;
    const result = await discoverOverBytes(
      splitAt(utf8(`${header}user,${user},,map\n`), utf8(prefix).length + offset),
    );
    expect(result).toEqual({
      success: "Found 1 GHES user and 0 team conflict(s).",
    });
    expect(listIdentityMappings(api, "server-org").map((row) => row.sourceIdentity)).toEqual([
      mappingKey("https://bitbucket.example/rest/api/1.0", `j${char}rg`),
    ]);
  },
);

test.each(INVALID_UTF8)(
  "manual discovery refuses conflicts with %s, recording nothing",
  async (_defect, bytes) => {
    const result = await discoverOverBytes([
      bytesOf(`${header}user,https://bitbucket.example/users/j`, bytes, "rg,,map\n"),
    ]);
    expect(result).toMatchObject({
      status: 502,
      data: { error: "Nothing was recorded. ghe-migrator conflicts output is not valid UTF-8" },
    });
    expect(listIdentityMappings(api, "server-org")).toEqual([]);
  },
);
