import { expect, test } from "bun:test";
import { normalizedBatchRequests } from "./batch-requests";

const scope = { targetOrg: "Dest", targetProfileId: "ghes" };

test("batch normalization keeps the first source/target pair and preserves explicit targets", () => {
  const existingKeys = new Set(["team/done\0done"]);
  const items = [
    { sourceRepo: "team/Done", targetRepo: "" },
    { sourceRepo: "   ", targetRepo: "" },
    { sourceRepo: " team/Repo ", targetRepo: "" },
    { sourceRepo: "TEAM/REPO", targetRepo: "repo" },
    { sourceRepo: "team/Repo", targetRepo: " Alternate " },
  ];
  const options = {
    ...scope,
    sourceProvider: "gitlab" as const,
    sourceApiUrl: "https://git.example",
  };
  expect(
    normalizedBatchRequests(
      { ...options, groupRepositories: false, items, repos: ["other"] },
      existingKeys,
    ),
  ).toEqual([
    { ...options, sourceRepo: "team/Repo", targetRepo: "Repo" },
    { ...options, sourceRepo: "team/Repo", targetRepo: " Alternate " },
  ]);
  expect([...existingKeys]).toEqual(["team/done\0done"]);
});

test("repository lists default to GitHub and derive the target name", () => {
  expect(normalizedBatchRequests({ ...scope, repos: [" org/Repo "] })).toEqual([
    { ...scope, sourceProvider: "github", sourceRepo: "org/Repo", targetRepo: "Repo" },
  ]);
});
