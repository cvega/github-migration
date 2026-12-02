import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, initStore } from "$lib/server/core/db";
import { BitbucketServerClient } from "$lib/server/source/bitbucket/client";
import { discoverBitbucketInventory } from "$lib/server/source/bitbucket/inventory";
import type { SourceNamespaceInventory, SourceProvider } from "$lib/source/types";
import { getProfileInventorySummary } from "./database/inventories";
import { profileStore } from "./database/schema";
import { runBitbucketInventoryProfile, runGitLabInventoryProfile } from "./inventory-runner";

beforeEach(() => initStore(":memory:", [profileStore]));
afterEach(closeStore);

function client(apiUrl: string) {
  let calls = 3;
  return {
    apiUrl,
    getApiCalls: () => calls,
    incrementCalls: () => {
      calls += 2;
    },
  };
}

function inventory(
  provider: SourceProvider,
  sourceApiUrl: string,
  namespace: string,
): SourceNamespaceInventory {
  return {
    version: 1,
    provider,
    sourceApiUrl,
    namespace,
    projectCount: { kind: "exact", value: 0 },
    projects: [],
  };
}

describe("inventory profile runners", () => {
  test.each([401, 403, 302])(
    "stops the run after the first size request returns %i",
    async (status) => {
      const paths: string[] = [];
      const source = new BitbucketServerClient({
        baseUrl: "https://bitbucket.example.com",
        username: "user",
        password: "fixture",
        fetch: async (input, init) => {
          const path = new URL(input.toString()).pathname;
          paths.push(path);
          if (path.endsWith("/application-properties")) return Response.json({ version: "9.0" });
          if (path.endsWith("/repos"))
            return Response.json({
              values: ["one", "two"].map((slug, index) => ({
                slug,
                name: slug,
                id: index + 1,
                public: false,
              })),
              isLastPage: true,
            });
          expect(init?.redirect).toBe("manual");
          expect(new Headers(init?.headers).get("Authorization")).toBe(
            `Basic ${btoa("user:fixture")}`,
          );
          return new Response(null, { status, headers: { location: "/login" } });
        },
      });
      const run = await runBitbucketInventoryProfile(
        source,
        { id: "probe", namespace: "PROJ" },
        undefined,
        {
          discover: (api, namespace) =>
            discoverBitbucketInventory(api, namespace, { includeStorage: true, checkLfs: true }),
        },
      );
      expect(run).toMatchObject({
        state: "failed",
        failureReason:
          "Bitbucket Data Center repository sizes need the migration user's password in BITBUCKET_SOURCE_TOKEN; HTTP access tokens can't read sizes.",
      });
      expect(paths).toEqual([
        "/rest/api/1.0/application-properties",
        "/rest/api/1.0/projects/PROJ/repos",
        "/projects/PROJ/repos/one/sizes",
      ]);
    },
  );
  test("requires route-composed provider dependencies", async () => {
    const gitlab = client("https://gitlab.example.com/api/v4");
    const bitbucket = client("https://bitbucket.example.com/rest/api/1.0");

    expect(
      runGitLabInventoryProfile(gitlab, { id: "gitlab-missing", namespace: "platform" }),
    ).rejects.toThrow("GitLab inventory runner dependencies are required");
    expect(
      runBitbucketInventoryProfile(bitbucket, {
        id: "bitbucket-missing",
        namespace: "PLATFORM",
      }),
    ).rejects.toThrow("Bitbucket inventory runner dependencies are required");
  });

  test("completes GitLab discovery and enrichment with API-call accounting", async () => {
    const sourceClient = client("https://gitlab.example.com/api/v4");
    const progress: number[] = [];
    const run = await runGitLabInventoryProfile(
      sourceClient,
      { id: "gitlab-success", namespace: "platform" },
      ({ discovered }) => progress.push(discovered),
      {
        discover: async (_client, namespace, options) => {
          sourceClient.incrementCalls();
          options.onProgress?.({
            provider: "gitlab",
            namespace,
            discovered: 0,
            page: 1,
          });
          return inventory("gitlab", sourceClient.apiUrl, namespace);
        },
        collectIdentities: async () => new Map(),
        enrich: async (_client, discovered) => ({
          version: 2,
          provider: "gitlab",
          sourceApiUrl: discovered.sourceApiUrl,
          namespace: discovered.namespace,
          projects: [],
        }),
      },
    );

    expect(run).toMatchObject({
      state: "completed",
      sourceProvider: "gitlab",
      totalRepos: 0,
      profiledRepos: 0,
      apiCalls: 2,
    });
    expect(progress).toEqual([0]);
    expect(getProfileInventorySummary(run.id)?.identityCounts?.people).toEqual({
      kind: "exact",
      value: 0,
    });
  });

  test("preserves provider API errors and rejects cross-provider GitLab results", async () => {
    const apiClient = client("https://gitlab.example.com/api/v4");
    const apiFailure = await runGitLabInventoryProfile(
      apiClient,
      { id: "gitlab-api-failure", namespace: "platform" },
      undefined,
      {
        discover: async () => {
          throw Object.assign(new Error("Authorization: Bearer inert-placeholder"), {
            status: 403,
          });
        },
        isApiError: () => true,
      },
    );
    expect(apiFailure).toMatchObject({
      state: "failed",
      failureReason: "GitLab inventory request failed (HTTP 403)",
    });

    const invalidClient = client("https://gitlab.example.com/api/v4");
    const invalid = await runGitLabInventoryProfile(
      invalidClient,
      { id: "gitlab-invalid", namespace: "platform" },
      undefined,
      {
        discover: async (_client, namespace) =>
          inventory("bitbucket-server", invalidClient.apiUrl, namespace),
      },
    );
    expect(invalid).toMatchObject({
      state: "failed",
      failureReason: "GitLab inventory response was invalid",
    });
  });

  test("completes Bitbucket discovery and classifies generic failures", async () => {
    const successClient = client("https://bitbucket.example.com/rest/api/1.0");
    const success = await runBitbucketInventoryProfile(
      successClient,
      { id: "bitbucket-success", namespace: "PLATFORM" },
      undefined,
      {
        discover: async (_client, namespace) =>
          inventory("bitbucket-server", successClient.apiUrl, namespace),
      },
    );
    expect(success).toMatchObject({
      state: "completed",
      sourceProvider: "bitbucket-server",
      totalRepos: 0,
    });

    const failedClient = client("https://bitbucket.example.com/rest/api/1.0");
    const failed = await runBitbucketInventoryProfile(
      failedClient,
      { id: "bitbucket-failed", namespace: "PLATFORM" },
      undefined,
      {
        discover: async () => {
          throw new Error("internal detail");
        },
      },
    );
    expect(failed).toMatchObject({
      state: "failed",
      failureReason: "Bitbucket Server inventory profiling failed",
    });
  });
});
