import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as decisions from "$lib/server/application/migrations/profile-decisions";
import { assignGrant, listGrants } from "$lib/server/application/self-service/grants";
import * as jobs from "$lib/server/application/self-service/jobs";
import {
  countOwnProfileRuns,
  listOwnProfileRuns,
} from "$lib/server/application/self-service/profiles";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import * as organizations from "$lib/server/core/target-organizations";
import { settleProfileInventoryRun } from "$lib/server/profile/database/inventories";
import { createProfileRun } from "$lib/server/profile/database/runs";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { gitLabMetricFixtures } from "$lib/source/gitlab-metrics/fixtures";
import type { GitLabProfileEnrichment, SourceProjectInventory } from "$lib/source/types";
import { GET, POST } from "./+server";

const grant = {
  sourceProvider: "gitlab" as const,
  sourceApiUrl: "https://gitlab.example/api/v4",
  namespace: "team/products",
  targetProfileId: "ghec",
  targetOrg: "landing",
  canMigrate: true,
};
const config = {
  GHEC_TARGET_TOKEN: "unit-test-only",
  GHEC_TARGET_ORGS: "landing",
  GITLAB_SOURCE_URL: "https://gitlab.example",
};
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  Object.assign(process.env, config);
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const id of ["admin", "alice"])
    getDb().run(
      `INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at) VALUES (?,?,'unused',?,'now','now')`,
      [id, id, id === "admin" ? "admin" : "operator"],
    );
  assignGrant("admin", "alice", grant);
});
afterEach(() => {
  closeStore();
  for (const key of Object.keys(config)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function snapshot(id: string, paths: string[], org = grant.namespace) {
  createProfileRun({
    id,
    org,
    sourceProvider: grant.sourceProvider,
    sourceApiUrl: grant.sourceApiUrl,
  });
  const observed = { kind: "exact" as const, value: 1 };
  const projects: SourceProjectInventory[] = paths.map((path, i) => ({
    provider: "gitlab",
    sourceId: String(i + 1),
    path,
    name: path.split("/").at(-1)!,
    visibility: "private",
    archived: false,
    defaultBranch: "main",
    lastActivityAt: null,
    repositorySizeBytes: observed,
    storageSizeBytes: observed,
    lfsObjectsSizeBytes: observed,
    packagesSizeBytes: observed,
    wikiSizeBytes: observed,
    uploadsSizeBytes: observed,
    jobArtifactsSizeBytes: observed,
    pipelineArtifactsSizeBytes: observed,
    snippetsSizeBytes: observed,
    containerRegistrySizeBytes: observed,
  }));
  const metric = {
    provider: "gitlab",
    endpointFamily: "project-issues",
    collectedAt: new Date(0).toISOString(),
    observation: { kind: "exact", value: 7, basis: "enumerated", scope: "visible" },
  } as const;
  const enrichment: GitLabProfileEnrichment = {
    provider: "gitlab",
    version: 2,
    sourceApiUrl: grant.sourceApiUrl,
    namespace: org,
    projects: projects.map(({ path, sourceId }) => ({
      path,
      sourceId,
      metrics: gitLabMetricFixtures({
        issues: metric,
        mergeRequests: metric,
        branches: metric,
        commits: metric,
        tags: metric,
        releases: metric,
        ciConfiguration: metric,
        protectedBranches: metric,
        inheritedProtectedBranches: metric,
        protectedTags: metric,
        projectWebhooks: { ...metric, eventCategories: [] },
        groupWebhooks: { ...metric, eventCategories: [] },
        deployKeys: {
          ...metric,
          endpointFamily: "project-deploy-keys",
          readOnlyCount: 2,
          pushCapableCount: 5,
        },
      }),
    })),
  };
  settleProfileInventoryRun(
    id,
    {
      version: 1,
      provider: "gitlab",
      sourceApiUrl: grant.sourceApiUrl,
      namespace: org,
      projectCount: { kind: "at-least", value: projects.length },
      projects,
    },
    777,
    1,
    enrichment,
  );
}

function event(id: string, view = "", body?: unknown) {
  const url = new URL(`https://app.example/api/profile/${id}?view=${view}`);
  return {
    params: { id },
    url,
    locals: { authEnabled: true, user: { id: "alice", role: "operator" } },
    request:
      body === undefined
        ? new Request(url)
        : new Request(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
  } as Parameters<typeof GET>[0];
}

test("mixed subgroup inventory is scoped before aggregation, planning limits, and list pagination", async () => {
  const nested = `${grant.namespace}/private-subgroup`;
  snapshot("mixed", [
    ...Array.from({ length: 500 }, (_, i) => `${nested}/r${i}`),
    `${grant.namespace}/direct`,
  ]);
  snapshot("sibling", ["team/other/hidden"], "team/other");
  expect(countOwnProfileRuns("alice")).toBe(1);
  expect(countOwnProfileRuns("alice", "other")).toBe(0);
  expect(listOwnProfileRuns("alice", 1, 0)).toMatchObject([
    {
      id: "mixed",
      totalRepos: 1,
      profiledRepos: 1,
      inventoryProjectCount: { kind: "at-least", value: 1 },
      metrics: { commits: { value: 7 } },
    },
  ]);
  const detail = await (await GET(event("mixed"))).json();
  expect(detail.inventorySummary).toMatchObject({
    projectsCaptured: 1,
    visibility: { private: 1 },
    metrics: { issues: { value: 7 } },
    deployKeyAccess: {
      readOnly: { kind: "exact", value: 2 },
      pushCapable: { kind: "exact", value: 5 },
    },
    storage: { storageSizeBytes: { value: 1 } },
  });
  expect(detail).toMatchObject({ scale: null, composition: null, summary: null, estimate: null });
  expect(detail.planningRepos.map((r: { nameWithOwner: string }) => r.nameWithOwner)).toEqual([
    `${grant.namespace}/direct`,
  ]);
  expect(JSON.stringify(detail)).not.toContain("private-subgroup");
  for (const view of ["", "repos", "status", "activity", "lfs"])
    expect((await GET(event("sibling", view))).status).toBe(404);
  getDb().run("DELETE FROM self_service_grants");
  expect((await GET(event("mixed", "repos"))).status).toBe(404);
  expect(countOwnProfileRuns("alice")).toBe(0);
});

test("profile submission rejects destination overrides, missing paths, read-only and revoked grants", async () => {
  snapshot("mine", [`${grant.namespace}/direct`]);
  const targetRead = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      { state: "active", role: "admin", organization: { login: grant.targetOrg } },
      { headers: { "x-oauth-scopes": "admin:org" } },
    ),
  );
  const submit = spyOn(jobs, "submitOwnBatch").mockReturnValue({
    batchId: "batch",
    jobIds: ["job"],
  });
  const grantId = listGrants("alice")[0]!.id;
  try {
    const response = await POST(event("mine", "", { repos: ["direct"], grantId }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ id: "batch" });
    expect(submit).toHaveBeenCalledWith(
      "alice",
      { grantId, repos: ["direct"] },
      undefined,
      undefined,
    );
  } finally {
    submit.mockRestore();
    targetRead.mockRestore();
  }
  for (const body of [
    { repos: ["direct"], targetOrg: "other" },
    { sourceProvider: "gitlab", repos: ["direct"] },
    { repos: ["missing"] },
    { repos: ["child/name"] },
  ]) {
    expect((await POST(event("mine", "", { ...body, grantId }))).status).toBe(400);
  }
  getDb().run("UPDATE self_service_grants SET can_migrate=0");
  expect((await POST(event("mine", "", { repos: ["direct"], grantId }))).status).toBe(403);
  getDb().run("DELETE FROM self_service_grants");
  expect((await POST(event("mine", "", { repos: ["direct"] }))).status).toBe(404);
});

test("policy feedback is scoped to the admitted grant and suppresses private CSV names", async () => {
  snapshot("mine", [`${grant.namespace}/direct`]);
  const grantId = listGrants("alice")[0]!.id;
  const selection = () => POST(event("mine", "", { repos: ["direct"], grantId }));
  using administration = spyOn(organizations, "targetAdministrationError").mockResolvedValue(null);
  using policy = spyOn(decisions, "profileDecisions").mockResolvedValue({
    policyPeople: [],
    roleSnapshot: undefined,
    people: [],
    assignedPeople: undefined,
    coverage: { people: "exact", teams: "exact" },
    decisions: {
      complete: true,
      message: "1 person who left needs a suspended account on GHES",
      manual: undefined,
      lookupUnavailable: undefined,
      left: {
        mode: "suspended",
        host: "ghes.example",
        heading: "1 person who left needs a suspended account on GHES",
        existing: 0,
        csv: "private-person",
      },
    },
  });
  const response = await selection();
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error:
      "1 person who left needs a suspended account on GHES. Ask an administrator to create the missing suspended accounts, then try again.",
  });
  expect(policy).toHaveBeenCalledTimes(1);
  administration.mockImplementationOnce(async () => {
    getDb().run("UPDATE self_service_grants SET can_migrate=0");
    return null;
  });
  expect((await selection()).status).toBe(403);
  expect(policy).toHaveBeenCalledTimes(1);
});

test("report submissions reject ambiguous, cross-source and read-only choices before creating jobs", async () => {
  process.env.GHEC_TARGET_ORGS = "landing,other";
  const other = { ...grant, targetOrg: "other" };
  assignGrant("admin", "alice", { ...other, canMigrate: false });
  assignGrant("admin", "alice", { ...other, namespace: "other-group" });
  snapshot("mine", [`${grant.namespace}/direct`]);
  const choices = listGrants("alice");
  for (const g of choices.filter((g) => g.targetOrg === "other"))
    expect((await POST(event("mine", "", { repos: ["direct"], grantId: g.id }))).status).toBe(403);
  expect((await POST(event("mine", "", { repos: ["direct"] }))).status).toBe(400);
  expect(getDb().query("SELECT count(*) n FROM migrations").get()).toEqual({ n: 0 });
});

test("an operator reads each view of its own run scoped to the granted namespace", async () => {
  snapshot("own", [`${grant.namespace}/direct`, `${grant.namespace}/second`]);
  const read = async (view: string, locals?: App.Locals) => {
    const args = event("own", view);
    const response = await GET(locals ? { ...args, locals } : args);
    return { status: response.status, body: await response.json() };
  };

  expect(await read("", { authEnabled: true } as App.Locals)).toEqual({
    status: 401,
    body: { error: "Authentication required" },
  });
  const status = await read("status");
  expect(status.status).toBe(200);
  expect(status.body.run).toMatchObject({ id: "own", org: grant.namespace });
  expect(status.body).not.toHaveProperty("planningRepos");
  const repos = await read("repos");
  expect(repos.status).toBe(200);
  // An inventory-only run has no readiness rows, so the scoped page is empty.
  expect(repos.body).toMatchObject({ repos: [], repoPage: { page: 1, total: 0 } });
  expect(repos.body).not.toHaveProperty("planningRepos");
  const detail = await read("");
  expect(detail.status).toBe(200);
  expect(detail.body.planningRepos).toHaveLength(2);
  for (const view of ["lfs", "activity"]) {
    expect(await read(view)).toEqual({
      status: 404,
      body: { error: "Bitbucket profile not found" },
    });
  }
  expect((await GET(event("missing"))).status).toBe(404);
  // A user that is not an operator is not scoped by grants.
  const admin = { authEnabled: true, user: { id: "admin", role: "admin" } } as App.Locals;
  snapshot("unassigned", ["team/other/hidden"], "team/other");
  expect((await GET({ ...event("unassigned"), locals: admin })).status).toBe(200);
});
