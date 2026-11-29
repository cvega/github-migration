import { expect, test } from "bun:test";
import {
  __setBitbucketToGhecDependenciesForTests,
  runBitbucketToGhecMigration,
} from "$lib/server/migrate/executors/bitbucket-to-ghec";
import {
  __setGitLabToGhecDependenciesForTests,
  runGitLabToGhecMigration,
} from "$lib/server/migrate/executors/gitlab-to-ghec";
import { BitbucketServerClient } from "$lib/server/source/bitbucket/client";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { createMigrationSourceRuntime } from "./source-runtime";

test.each([
  ["gitlab", 502, "reconciliation_required"],
  ["gitlab", 403, "failed"],
  ["bitbucket-server", 504, "reconciliation_required"],
  ["bitbucket-server", 200, "reconciliation_required"],
  ["bitbucket-server", 403, "failed"],
] as const)(
  "classifies %s export response %i without resubmission",
  async (sourceProvider, status, state) => {
    let submissions = 0;
    const fetch = async () => {
      submissions++;
      return Response.json({}, { status });
    };
    const shared = {
      resolveTargetAuth: () => ({ token: "fixture" }),
      doesOrgExist: async () => true,
      doesRepoExist: async () => false,
      updateCheckpoint: () => {},
    };
    const gitlab = sourceProvider === "gitlab";
    const restore = gitlab
      ? __setGitLabToGhecDependenciesForTests({
          ...shared,
          getSourceClient: () =>
            new GitLabClient({ baseUrl: "https://gitlab.invalid", token: "fixture", fetch }),
        })
      : __setBitbucketToGhecDependenciesForTests({
          ...shared,
          getSourceClient: () =>
            new BitbucketServerClient({
              baseUrl: "https://bitbucket.invalid",
              username: "fixture",
              password: "fixture",
              fetch,
            }),
        });
    try {
      const run = gitlab ? runGitLabToGhecMigration : runBitbucketToGhecMigration;
      const result = await run({
        sourceProvider,
        sourceRepo: gitlab ? "group/project" : "PROJ/repo",
        targetOrg: "cloud",
        emit: () => {},
      });
      expect(result).toMatchObject({ state, githubMigrationId: null });
      expect(submissions).toBe(1);
    } finally {
      restore();
    }
  },
);

test("each provider resolves a blank source URL to its own server-configured source", () => {
  const keys = [
    "GH_SOURCE_API_URL",
    "GITLAB_SOURCE_API_URL",
    "BITBUCKET_SERVER_URL",
    "BITBUCKET_SERVER_ALLOW_INSECURE_HTTP",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.GH_SOURCE_API_URL = "https://ghes.example.com/api/v3";
  process.env.GITLAB_SOURCE_API_URL = "https://gitlab.example.com";
  process.env.BITBUCKET_SERVER_URL = "http://bitbucket.example.com";
  process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = "true";
  try {
    const { resolveEffectiveSourceApiUrl: resolve } = createMigrationSourceRuntime();
    expect(resolve({})).toBe("https://ghes.example.com/api/v3");
    expect(resolve({ sourceToken: "request" })).toBe("https://api.github.com");
    expect(resolve({ sourceProvider: "gitlab" })).toBe("https://gitlab.example.com/api/v4");
    expect(resolve({ sourceProvider: "gitlab", sourceApiUrl: " https://gl.example " })).toBe(
      "https://gl.example/api/v4",
    );
    expect(resolve({ sourceProvider: "bitbucket-server" })).toBe(
      "http://bitbucket.example.com/rest/api/1.0",
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
