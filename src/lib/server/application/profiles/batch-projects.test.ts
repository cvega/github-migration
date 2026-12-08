import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeStore, initStore } from "$lib/server/core/db";
import { settleProfileInventoryRun } from "$lib/server/profile/database/inventories";
import { completeProfileRun, createProfileRun } from "$lib/server/profile/database/runs";
import { profileStore } from "$lib/server/profile/database/schema";
import type { SourceProjectInventory } from "$lib/source/types";
import { loadBatchProjects } from "./batch-projects";

const apiUrl = "https://gitlab.example/api/v4";
let savedGroups: string | undefined;
let savedOrgs: string | undefined;
beforeEach(() => {
  initStore(":memory:", [profileStore]);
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
