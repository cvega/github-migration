import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { AuthUser } from "$lib/auth-user";
import type { Migration } from "$lib/migrate/types";
import * as auth from "$lib/server/core/auth";
import { initStore } from "$lib/server/core/db";
import * as organizations from "$lib/server/core/target-organizations";
import { insertEvent } from "$lib/server/migrate/database/events";
import { insertMigration } from "$lib/server/migrate/database/migrations";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { load } from "./+layout.server";

const ENV_KEYS = [
  "GITHUB_SOURCE_URL",
  "GITHUB_SOURCE_ORGS",
  "GHEC_TARGET_ORGS",
  "GITHUB_SOURCE_APP_ID",
  "GITHUB_SOURCE_APP_PRIVATE_KEY",
  "GITHUB_SOURCE_APP_INSTALLATION_ID",
  "GHES_TARGET_NAME",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GITLAB_SOURCE_GROUPS",
  "BITBUCKET_SOURCE_PROJECTS",
] as const;

const SENTINELS = [
  "internal-source.example.com",
  "internal-target.example.com",
  "source-org-sentinel",
  "target-org-sentinel",
  "internal-app-id",
  "gitlab-namespace-sentinel",
  "BITBUCKET-SENTINEL",
  "internal-repo-sentinel",
  "failure-summary-sentinel",
];

let savedEnv: Record<string, string | undefined>;

const AUTHENTICATED_USER: AuthUser = {
  id: "user-1",
  username: "operator",
  displayName: "Migration Operator",
  role: "operator",
  isActive: true,
  mustChangePassword: false,
};

function event(authEnabled: boolean, user?: AuthUser, routeId?: string) {
  return {
    locals: { authEnabled, user },
    route: { id: routeId },
  };
}

async function loadLayout(authEnabled: boolean, user?: AuthUser, routeId?: string) {
  const data = await load(event(authEnabled, user, routeId) as Parameters<typeof load>[0]);
  if (!data) throw new Error("Root layout did not return data");
  return data;
}

function expectNoSentinels(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const sentinel of SENTINELS) expect(serialized).not.toContain(sentinel);
}

function sentinelMigration(): Migration {
  return {
    id: "layout-sentinel",
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "github",
    sourceApiUrl: "https://internal-source.example.com/api/v3",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "source-org-sentinel",
    sourceRepo: "internal-repo-sentinel",
    targetOrg: "target-org-sentinel",
    targetRepo: "internal-repo-sentinel",
    state: "failed",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-08-15T12:00:00.000Z",
    completedAt: "2026-08-15T12:01:00.000Z",
    elapsedSeconds: 60,
    authMode: null,
    requestOptions: null,
  };
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

  process.env.GITHUB_SOURCE_URL = "https://internal-source.example.com/api/v3";
  process.env.GITHUB_SOURCE_ORGS = "source-org-sentinel";
  process.env.GHEC_TARGET_ORGS = "target-org-sentinel";
  process.env.GITHUB_SOURCE_APP_ID = "internal-app-id";
  process.env.GITHUB_SOURCE_APP_PRIVATE_KEY = "private-key-sentinel";
  process.env.GITHUB_SOURCE_APP_INSTALLATION_ID = "12345";
  process.env.GHES_TARGET_NAME = "Internal target sentinel";
  process.env.GHES_TARGET_URL = "https://internal-target.example.com/api/v3";
  process.env.GHES_TARGET_ORGS = "target-org-sentinel";
  process.env.GITLAB_SOURCE_GROUPS = "gitlab-namespace-sentinel";
  process.env.BITBUCKET_SOURCE_PROJECTS = "BITBUCKET-SENTINEL";

  initStore(":memory:", DOMAIN_STORES);
  insertMigration(sentinelMigration());
  insertEvent({
    migrationId: "layout-sentinel",
    eventType: "failure",
    phase: null,
    payload: { error: "failure-summary-sentinel" },
    createdAt: "2026-08-15T12:00:00.000Z",
  });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe("root layout authentication boundary", () => {
  test("returns only the public contract without a session", async () => {
    const data = await loadLayout(true);
    expect(data).toEqual({ authEnabled: true });
    expectNoSentinels(data);
  });

  test("operators receive scoped totals and no global data", async () => {
    const config = spyOn(auth, "getAuthConfig");
    try {
      const data = await loadLayout(true, AUTHENTICATED_USER);
      expect(data.currentUser).toEqual(AUTHENTICATED_USER);
      expect(data.profileCount).toBe(0);
      expect(data.migrationCount).toBe(0);
      expectNoSentinels(data);
      expect(config).not.toHaveBeenCalled();
    } finally {
      config.mockRestore();
    }
  });
  test("retains operational data for an administrator", async () => {
    const admin = { ...AUTHENTICATED_USER, role: "admin" as const };
    const data = await loadLayout(true, admin);
    const serialized = JSON.stringify(data);
    expect(data.currentUser).toEqual(admin);
    expect(serialized).toContain("internal-source.example.com");
    expect(serialized).toContain("internal-repo-sentinel");
    expect(serialized).toContain("failure-summary-sentinel");
  });

  test("retains operational data when authentication is disabled", async () => {
    const data = await loadLayout(false);
    const serialized = JSON.stringify(data);
    expect(data.authEnabled).toBe(false);
    expect(serialized).toContain("internal-source.example.com");
    expect(serialized).toContain("internal-repo-sentinel");
    expect(serialized).toContain("failure-summary-sentinel");
  });
});

test("only the new migration picker loads target organizations", async () => {
  const picker = spyOn(organizations, "pickerTarget");
  try {
    const profile = await loadLayout(false, undefined, "/profile/[id]");
    expect(profile.targetProfiles?.length).toBeGreaterThan(0);
    expect(picker).not.toHaveBeenCalled();
    await loadLayout(false, undefined, "/migrate/new");
    expect(picker).toHaveBeenCalled();
  } finally {
    picker.mockRestore();
  }
});
