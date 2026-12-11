import { afterEach, beforeEach, expect, test } from "bun:test";
import { assignGrant } from "$lib/server/application/self-service/grants";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { saveTargetVisibility } from "$lib/server/core/target-visibility";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { settleProfileInventoryRun } from "$lib/server/profile/database/inventories";
import { completeProfileRun, createProfileRun } from "$lib/server/profile/database/runs";
import { profileStore } from "$lib/server/profile/database/schema";
import type { SourceProjectInventory } from "$lib/source/types";
import { loadBatchProjects } from "./batch-projects";

const apiUrl = "https://gitlab.example/api/v4";
let savedGroups: string | undefined;
let savedOrgs: string | undefined;
beforeEach(() => {
  initStore(":memory:", [authStore, profileStore]);
  savedGroups = process.env.GITLAB_SOURCE_GROUPS;
  savedOrgs = process.env.GITHUB_SOURCE_ORGS;
  process.env.GITLAB_SOURCE_GROUPS = "platform,unprofiled";
  process.env.GITHUB_SOURCE_ORGS = "engineering";
});
afterEach(() => {
  closeStore();
  if (savedGroups === undefined) delete process.env.GITLAB_SOURCE_GROUPS;
  else process.env.GITLAB_SOURCE_GROUPS = savedGroups;
  if (savedOrgs === undefined) delete process.env.GITHUB_SOURCE_ORGS;
  else process.env.GITHUB_SOURCE_ORGS = savedOrgs;
});

const unknown = { kind: "unavailable", reason: "not-reported" } as const;
function repo(path: string): SourceProjectInventory {
  return {
    provider: "gitlab",
    sourceId: path,
    path,
    name: path.split("/").at(-1) ?? path,
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    lastActivityAt: null,
    repositorySizeBytes: { kind: "at-least", value: 1024 },
    storageSizeBytes: unknown,
    lfsObjectsSizeBytes: unknown,
    packagesSizeBytes: unknown,
    wikiSizeBytes: unknown,
    uploadsSizeBytes: unknown,
    jobArtifactsSizeBytes: unknown,
    pipelineArtifactsSizeBytes: unknown,
    snippetsSizeBytes: unknown,
    containerRegistrySizeBytes: unknown,
  };
}

function snapshot(org: string, nowMs: number, paths: string[], sourceApiUrl = apiUrl) {
  const id = String(nowMs);
  createProfileRun({ id, org, sourceProvider: "gitlab", sourceApiUrl, nowMs });
  settleProfileInventoryRun(
    id,
    {
      version: 1,
      provider: "gitlab",
      namespace: org,
      sourceApiUrl,
      projectCount: { kind: "exact", value: paths.length },
      projects: paths.map(repo),
    },
    1,
    nowMs,
  );
}

test("uses the latest scoped profiles and keeps full subgroup paths", () => {
  snapshot("platform/subgroup", 1, ["platform/subgroup/removed"]);
  snapshot("platform", 2, ["platform/direct", "platform/subgroup/current"]);
  snapshot("private", 3, ["private/hidden"]);
  snapshot("platform", 4, ["platform/other-instance"], "https://other.example/api/v4");
  createProfileRun({
    id: "unfinished",
    org: "platform",
    sourceProvider: "gitlab",
    sourceApiUrl: apiUrl,
    nowMs: 5,
  });
  const github = { apiUrl: "https://api.github.com", namespaces: ["engineering"] };
  createProfileRun({ id: "github", org: "engineering", sourceApiUrl: github.apiUrl, nowMs: 6 });
  completeProfileRun("github", 6);
  const catalog = loadBatchProjects({
    github,
    gitlab: { apiUrl, namespaces: ["platform", "unprofiled"] },
    "bitbucket-server": { apiUrl: "", namespaces: [] },
  });
  expect(catalog.gitlab).toEqual([
    {
      namespace: "platform",
      profiledAt: new Date(2).toISOString(),
      repositories: [{ path: "platform/direct", sizeKb: 1, lowerBound: true }],
    },
    {
      namespace: "platform/subgroup",
      profiledAt: new Date(2).toISOString(),
      repositories: [{ path: "platform/subgroup/current", sizeKb: 1, lowerBound: true }],
    },
    { namespace: "unprofiled", profiledAt: null, repositories: [] },
  ]);
  expect(catalog.github).toEqual([
    { namespace: "engineering", profiledAt: new Date(6).toISOString(), repositories: [] },
  ]);
  expect(catalog["bitbucket-server"]).toEqual([]);
});

test("operator page projects only direct repositories from the caller's current exact assignments", async () => {
  const { loadWizardProjects } = await import(
    "../../../../routes/migrate/new/page-projects.server"
  );
  const settings = {
    GITLAB_SOURCE_URL: apiUrl,
    GHEC_TARGET_ORGS: "engineering,other",
    GHEC_TARGET_URL: "https://api.github.com",
  };
  const original = Object.keys(settings).map((key) => [key, process.env[key]] as const);
  const grant = {
    namespace: "platform",
    targetProfileId: "ghec",
    targetOrg: "engineering",
    sourceProvider: "gitlab" as const,
    sourceApiUrl: apiUrl,
    canMigrate: true,
  };
  try {
    Object.assign(process.env, settings);
    for (const id of ["admin", "alice", "bob"]) {
      getDb().run(
        "INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at) VALUES (?,?, 'unused',?,'now','now')",
        [id, id, id === "admin" ? "admin" : "operator"],
      );
    }
    assignGrant("admin", "alice", grant);
    assignGrant("admin", "alice", { ...grant, namespace: "unprofiled", canMigrate: false });
    assignGrant("admin", "alice", { ...grant, targetOrg: "other" });
    snapshot("platform", 1, ["platform/removed"]);
    snapshot("platform", 2, ["platform/current", "platform/subgroup/private"]);
    const projects = async (id: string) =>
      (await loadWizardProjects({ locals: { user: { id, role: "operator" } } } as never))
        ?.assignedProjects;
    saveTargetVisibility(requireMigrationTargetProfile("ghec"), ["internal"], "internal");
    const alice = await projects("alice");
    expect(alice?.[0]?.assignment).toMatchObject({
      targetOrg: "engineering",
      sourceProvider: "gitlab",
      visibility: "internal",
      groupedImports: false,
    });
    expect(alice).toHaveLength(3);
    expect(alice?.[0]?.assignment?.source).toBe("GitLab Self-Managed · gitlab.example");
    expect(alice?.[0]?.assignment?.destination).toBe("github.com / engineering");
    expect(alice?.[1]?.assignment?.destination).toBe("github.com / other");
    expect(alice?.[0]?.repositories).toEqual([
      { path: "platform/current", sizeKb: 1, lowerBound: true },
    ]);
    expect(alice?.[2]).toMatchObject({
      profiledAt: null,
      repositories: [],
      assignment: { route: alice?.[0]?.assignment?.route, canMigrate: false },
    });
    expect(alice?.[1]?.assignment?.route).not.toBe(alice?.[0]?.assignment?.route);
    expect(JSON.stringify(alice)).not.toContain(apiUrl);
    expect(await projects("bob")).toEqual([]);
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
