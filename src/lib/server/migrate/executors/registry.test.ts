import { describe, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { resumeBitbucketToGhecMigration, runBitbucketToGhecMigration } from "./bitbucket-to-ghec";
import { resumeBitbucketToGhesMigration, runBitbucketToGhesMigration } from "./bitbucket-to-ghes";
import { resumeGitHubToGhecMigration, runGitHubToGhecMigration } from "./github-to-ghec";
import { resumeGitLabToGhecMigration, runGitLabToGhecMigration } from "./gitlab-to-ghec";
import { resumeGitLabToGhesMigration, runGitLabToGhesMigration } from "./gitlab-to-ghes";
import { getExecutorForMigration, getRegisteredMigrationExecutor } from "./registry";

describe("migration executor registry", () => {
  test.each([
    ["github", "ghec", runGitHubToGhecMigration, resumeGitHubToGhecMigration],
    ["gitlab", "ghec", runGitLabToGhecMigration, resumeGitLabToGhecMigration],
    ["gitlab", "ghes", runGitLabToGhesMigration, resumeGitLabToGhesMigration],
    ["bitbucket-server", "ghec", runBitbucketToGhecMigration, resumeBitbucketToGhecMigration],
    ["bitbucket-server", "ghes", runBitbucketToGhesMigration, resumeBitbucketToGhesMigration],
  ] as const)(
    "dispatches %s -> %s without crossing providers",
    (sourceProvider, targetPlatform, run, resume) => {
      const route = {
        sourceProvider,
        targetPlatform,
        targetProfileId: targetPlatform,
        targetApiUrl: "https://api.github.com",
      };
      for (const executor of [
        getRegisteredMigrationExecutor(route),
        getExecutorForMigration(route as Migration),
      ]) {
        expect(executor.run).toBe(run);
        expect(executor.resume).toBe(resume);
      }
    },
  );

  test("defaults an omitted route to GitHub cloud", () => {
    expect(getRegisteredMigrationExecutor({}).run).toBe(runGitHubToGhecMigration);
    expect(getRegisteredMigrationExecutor({}).resume).toBe(resumeGitHubToGhecMigration);
  });

  test("rejects github to GHES", () => {
    expect(() =>
      getRegisteredMigrationExecutor({ sourceProvider: "github", targetPlatform: "ghes" }),
    ).toThrow();
  });

  test.each(["https://gitlab.com/api/v4", "https://gitlab.example.invalid/api/v4"])(
    "selects the GitLab executor for %s by target platform",
    (sourceApiUrl) => {
      for (const [targetPlatform, run] of [
        ["ghes", runGitLabToGhesMigration],
        ["ghec", runGitLabToGhecMigration],
      ] as const) {
        expect(
          getRegisteredMigrationExecutor({ sourceProvider: "gitlab", sourceApiUrl, targetPlatform })
            .run,
        ).toBe(run);
      }
    },
  );
});
