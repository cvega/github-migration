import { beforeEach, describe, expect, test } from "bun:test";
import type { RepoSignals } from "$lib/profile/types";
import { initStore } from "$lib/server/core/db";
import {
  saveProfileInventory,
  settleProfileInventoryRun,
} from "$lib/server/profile/database/inventories";
import { recordRepoProfile } from "$lib/server/profile/database/repos";
import { startRepositoryAnalysis } from "$lib/server/profile/database/repository-analysis-runs";
import { completeProfileRun, createProfileRun } from "$lib/server/profile/database/runs";
import { DOMAIN_STORES } from "$lib/server/schemas";
import type { SourceNamespaceInventory } from "$lib/source/types";
import { GET } from "./+server";

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
});

type GetArgs = Parameters<typeof GET>[0];

describe("GET /api/profile/[id]", () => {
  test("downloads a profile-scoped Bitbucket LFS report", async () => {
    const args = {
      params: { id: "bb-lfs" },
      url: new URL("https://example.test/api/profile/bb-lfs?view=lfs"),
    } as GetArgs;
    expect((await GET(args)).status).toBe(404);
    createProfileRun({
      id: "bb-lfs",
      sourceProvider: "bitbucket-server",
      sourceApiUrl: "https://bb.example.com/rest/api/1.0",
      org: "BB",
    });
    const response = await GET(args);
    expect(response.headers.get("content-disposition")).toContain(
      'filename="lfs-tracking-bb-lfs.json"',
    );
    expect(await response.json()).toMatchObject({
      profileId: "bb-lfs",
      project: "BB",
      repositories: [],
    });
  });
  test("returns a Bitbucket review activity page", async () => {
    createProfileRun({
      id: "bb-activity",
      sourceProvider: "bitbucket-server",
      sourceApiUrl: "https://bb.example.com/rest/api/1.0",
      org: "BB",
    });
    const response = await GET({
      params: { id: "bb-activity" },
      url: new URL("https://example.test/api/profile/bb-activity?view=activity&page=1"),
    } as GetArgs);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({ rows: [], pagination: { page: 1, total: 0 } });
  });

  test("returns a compact GitLab summary with uncertainty and no full inventory", async () => {
    createProfileRun({
      id: "gitlab-detail",
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example.com/api/v4",
      org: "platform/products",
    });
    const inventory: SourceNamespaceInventory = {
      version: 1,
      provider: "gitlab",
      sourceApiUrl: "https://gitlab.example.com/api/v4",
      namespace: "platform/products",
      projectCount: { kind: "at-least", value: 0 },
      projects: [],
    };
    saveProfileInventory("gitlab-detail", inventory);

    const response = await GET({
      params: { id: "gitlab-detail" },
      url: new URL("https://example.test/api/profile/gitlab-detail"),
    } as GetArgs);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.scale).toMatchObject({ repos: 0 });
    expect(body.inventorySummary.projectCount).toEqual({ kind: "at-least", value: 0 });
    expect(body).not.toHaveProperty("inventory");
    expect(JSON.stringify(body)).not.toContain('"projects"');
  });

  test.each([
    ["gitlab", "https://gitlab.example.com/api/v4"],
    ["bitbucket-server", "https://bb.example.com/rest/api/1.0"],
  ] as const)(
    "returns unavailable rollup fields for completed %s inventories",
    async (provider, sourceApiUrl) => {
      const id = "inventory-detail";
      const namespace = "TEAM";
      const unavailable = { kind: "unavailable", reason: "not-reported" } as const;
      createProfileRun({ id, sourceProvider: provider, sourceApiUrl, org: namespace });
      settleProfileInventoryRun(
        id,
        {
          version: 1,
          provider,
          sourceApiUrl,
          namespace,
          projectCount: { kind: "exact", value: 1 },
          projects: [
            {
              provider,
              sourceId: "1",
              path: "TEAM/widget",
              name: "widget",
              visibility: "private",
              archived: false,
              defaultBranch: "main",
              lastActivityAt: null,
              repositorySizeBytes: unavailable,
              storageSizeBytes: unavailable,
              lfsObjectsSizeBytes: { kind: "exact", value: 0 },
              packagesSizeBytes: unavailable,
              wikiSizeBytes: unavailable,
              uploadsSizeBytes: unavailable,
              jobArtifactsSizeBytes: unavailable,
              pipelineArtifactsSizeBytes: unavailable,
              snippetsSizeBytes: unavailable,
              containerRegistrySizeBytes: unavailable,
            },
          ],
        },
        1,
      );

      const response = await GET({
        params: { id },
        url: new URL(`https://example.test/api/profile/${id}`),
      } as GetArgs);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        run: { state: "completed" },
        scale: null,
        composition: null,
        summary: null,
        estimate: null,
        inventorySummary: {
          projectsCaptured: 1,
          projectCount: { kind: "exact", value: 1 },
          storage: {
            storageSizeBytes: unavailable,
            lfsObjectsSizeBytes: { kind: "exact", value: 0 },
          },
        },
      });
    },
  );

  test.each([
    ["gitlab", "https://gitlab.example.com/api/v4"],
    ["bitbucket-server", "https://bb.example.com/rest/api/1.0"],
  ] as const)(
    "returns unavailable rollup fields for failed %s inventories",
    async (provider, sourceApiUrl) => {
      const id = "failed-inventory";
      const namespace = "TEAM";
      const unavailable = { kind: "unavailable", reason: "forbidden" } as const;
      createProfileRun({ id, sourceProvider: provider, sourceApiUrl, org: namespace });
      settleProfileInventoryRun(
        id,
        {
          version: 1,
          provider,
          sourceApiUrl,
          namespace,
          projectCount: unavailable,
          projects: [],
        },
        1,
      );

      const response = await GET({
        params: { id },
        url: new URL(`https://example.test/api/profile/${id}`),
      } as GetArgs);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        run: { state: "failed" },
        scale: null,
        composition: null,
        summary: null,
        estimate: null,
        inventorySummary: {
          projectCount: unavailable,
          storage: { storageSizeBytes: unavailable },
        },
      });
    },
  );

  test("returns only run status and inventory summary for status polling", async () => {
    createProfileRun({
      id: "gitlab-status",
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example.com/api/v4",
      org: "platform/products",
    });

    const response = await GET({
      params: { id: "gitlab-status" },
      url: new URL("https://example.test/api/profile/gitlab-status?view=status"),
    } as GetArgs);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ run: expect.any(Object), inventorySummary: null });
    expect(body).not.toHaveProperty("repos");
    expect(body).not.toHaveProperty("summary");
  });

  test("returns a bounded, filtered repository page without profile aggregates", async () => {
    createProfileRun({
      id: "github-page",
      sourceApiUrl: "https://api.github.com",
      org: "acme",
    });
    const signals: RepoSignals = {
      name: "widget",
      nameWithOwner: "acme/widget",
      visibility: "PRIVATE",
      isArchived: false,
      isFork: false,
      isEmpty: false,
      diskUsageKb: 100,
      hasWiki: false,
      hasIssues: true,
      hasProjects: false,
      hasDiscussions: false,
      hasPages: false,
      defaultBranch: "main",
      pushedAt: null,
      updatedAt: null,
      commitsCount: 0,
      discussionsCount: 0,
      projectsV2Count: 0,
      environmentsCount: 0,
      releaseAssetBytes: 0,
      releaseAssetScanComplete: true,
      branchRuleScanComplete: true,
      stargazerCount: 0,
      watcherCount: 0,
      forkCount: 0,
      rulesetCount: 0,
      branchProtectionRuleCount: 0,
      branchProtectionRulesUsingUnmigratedFeatures: 0,
      packagesCount: 0,
      usesLfs: false,
      workflowFileCount: 0,
      webhooksCount: 0,
      hasCodeScanningAlerts: false,
      collaboratorsCount: 0,
      tagProtectionCount: 0,
      issuesCount: 0,
      pullRequestsCount: 0,
      branchesCount: 0,
      tagsCount: 0,
      releasesCount: 0,
    };
    recordRepoProfile("github-page", signals, {
      nameWithOwner: "acme/widget",
      summary: {
        applies: 1,
        blockers: 1,
        warnings: 0,
        infos: 0,
        clear: 0,
        indeterminate: 0,
      },
      findings: [],
    });

    const incomplete = await GET({
      params: { id: "github-page" },
      url: new URL("https://example.test/api/profile/github-page"),
    } as GetArgs);
    expect(await incomplete.json()).toMatchObject({
      repos: [],
      scale: null,
      summary: null,
      estimate: null,
    });
    completeProfileRun("github-page");
    const response = await GET({
      params: { id: "github-page" },
      url: new URL(
        "https://example.test/api/profile/github-page?view=repos&page=1&search=widget&readiness=blockers",
      ),
    } as GetArgs);
    const body = await response.json();

    expect(body.repoPage).toEqual({ page: 1, totalPages: 1, total: 1, limit: 25 });
    expect(body.repos).toHaveLength(1);
    expect(body).not.toHaveProperty("scale");
    expect(body).not.toHaveProperty("planningRepos");
  });

  test("returns 404 for an unknown run", async () => {
    const response = await GET({
      params: { id: "missing" },
      url: new URL("https://example.test/api/profile/missing"),
    } as GetArgs);

    expect(response.status).toBe(404);
  });

  test("returns the selected repository analysis with profile detail", async () => {
    createProfileRun({
      id: "analysis-profile",
      sourceApiUrl: "https://api.github.com",
      org: "acme",
    });
    const signals: RepoSignals = {
      name: "widget",
      nameWithOwner: "acme/widget",
      visibility: "PRIVATE",
      isArchived: false,
      isFork: false,
      isEmpty: false,
      diskUsageKb: 100,
      hasWiki: false,
      hasIssues: true,
      hasProjects: false,
      hasDiscussions: false,
      hasPages: false,
      defaultBranch: "main",
      pushedAt: null,
      updatedAt: null,
      commitsCount: 0,
      discussionsCount: 0,
      projectsV2Count: 0,
      environmentsCount: 0,
      releaseAssetBytes: 0,
      releaseAssetScanComplete: true,
      branchRuleScanComplete: true,
      stargazerCount: 0,
      watcherCount: 0,
      forkCount: 0,
      rulesetCount: 0,
      branchProtectionRuleCount: 0,
      branchProtectionRulesUsingUnmigratedFeatures: 0,
      packagesCount: 0,
      usesLfs: false,
      workflowFileCount: 0,
      webhooksCount: 0,
      hasCodeScanningAlerts: false,
      collaboratorsCount: 0,
      tagProtectionCount: 0,
      issuesCount: 0,
      pullRequestsCount: 0,
      branchesCount: 1,
      tagsCount: 0,
      releasesCount: 0,
    };
    recordRepoProfile("analysis-profile", signals, {
      nameWithOwner: signals.nameWithOwner,
      summary: { applies: 0, blockers: 0, warnings: 0, infos: 0, clear: 1, indeterminate: 0 },
      findings: [],
    });
    completeProfileRun("analysis-profile");
    startRepositoryAnalysis("analysis-profile", {
      newId: (() => {
        let id = 0;
        return () => `analysis-id-${id++}`;
      })(),
      nowMs: () => 1_786_944_000_000,
    });

    const response = await GET({
      params: { id: "analysis-profile" },
      url: new URL("https://example.test/api/profile/analysis-profile"),
    } as GetArgs);
    const body = await response.json();

    expect(body.repositoryAnalysis.run).toMatchObject({ state: "queued", selectedRepoCount: 1 });
    expect(body.repositoryAnalysis.jobs[0]).toMatchObject({
      nameWithOwner: "acme/widget",
      state: "queued",
    });
  });
});

describe("provider-only profile views", () => {
  test.each(["github", "gitlab"] as const)(
    "a %s profile has no Bitbucket LFS or activity report",
    async (sourceProvider) => {
      createProfileRun({
        id: "not-bitbucket",
        sourceProvider,
        sourceApiUrl:
          sourceProvider === "github" ? "https://api.github.com" : "https://gitlab.example/api/v4",
        org: "acme",
      });
      for (const view of ["lfs", "activity"]) {
        const response = await GET({
          params: { id: "not-bitbucket" },
          url: new URL(`https://example.test/api/profile/not-bitbucket?view=${view}`),
        } as GetArgs);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: "Bitbucket profile not found" });
      }
    },
  );

  test("repository analysis starts only for a GitHub profile", () => {
    createProfileRun({
      id: "gitlab-analysis",
      sourceProvider: "gitlab",
      sourceApiUrl: "https://gitlab.example/api/v4",
      org: "acme",
    });
    completeProfileRun("gitlab-analysis");
    expect(() => startRepositoryAnalysis("gitlab-analysis")).toThrow(
      "Repository analysis is available only for GitHub profiles",
    );
  });
});
