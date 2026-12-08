import { expect, mock, test } from "bun:test";
import { planGhesImports } from "./import-plan";

const gitlab = {
  sourceProvider: "gitlab",
  sourceApiUrl: "https://gitlab.com/api/v4",
  targetPlatform: "ghes",
  targetOrg: "destination",
} as const;
const repo = (sourceRepo: string) => ({ sourceRepo, targetRepo: sourceRepo.split("/").join("-") });

test("packs by full namespace, preserving batch order, exact scope and destination names", () => {
  const paths = ["z/api", "a/core/z", "a/apps/api", "a/core/a"];
  const read = mock((_provider: string, _url: string, _path: string) => 1);
  const plan = planGhesImports({ ...gitlab, items: paths.map(repo) }, read);
  expect(plan).toEqual({
    targetOrg: "destination",
    imports: [
      {
        sizeBytes: 4,
        repositories: ["a/apps/api", "a/core/z", "a/core/a", "z/api"].map((path) => ({
          ...repo(path),
          sizeBytes: 1,
        })),
      },
    ],
  });
  expect(read.mock.calls).toEqual(paths.map((path) => ["gitlab", gitlab.sourceApiUrl, path]));
});

test("starts a new import after 50 repositories", () => {
  const items = Array.from({ length: 51 }, (_, i) => repo(`TEAM/r${i}`));
  const plan = planGhesImports(
    {
      ...gitlab,
      sourceProvider: "bitbucket-server",
      sourceApiUrl: "https://bitbucket.test/rest/api/1.0",
      items,
    },
    () => 0,
  );
  expect(plan?.imports.map((group) => group.repositories.length)).toEqual([50, 1]);
});

test("uses the decimal byte limit inclusively and isolates oversized repositories", () => {
  const sizes = [19e9, 1e9, 1, 20e9 + 1, 0, 20e9];
  const items = sizes.map((_, i) => repo(`apps/r${i}`));
  const plan = planGhesImports(
    { ...gitlab, sourceApiUrl: "https://gitlab.test/api/v4", items },
    (_provider, _url, path) => sizes[Number(path.slice(-1))]!,
  );
  expect(plan?.imports.map((group) => [group.sizeBytes, group.repositories.length])).toEqual([
    [20e9, 2],
    [1, 1],
    [20e9 + 1, 1],
    [20e9, 2],
  ]);
});

test("missing size refuses the plan with the repository's existing preflight message", () => {
  const items = [repo("apps/known"), repo("apps/unknown")];
  expect(() =>
    planGhesImports({ ...gitlab, items }, (_provider, _url, path) =>
      path === "apps/known" ? 0 : null,
    ),
  ).toThrow("apps/unknown hasn't been profiled");
});

test.each([
  { ...gitlab, targetPlatform: "ghec" as const },
  { ...gitlab, sourceProvider: "github" as const, sourceApiUrl: "https://api.github.com" },
  {
    ...gitlab,
    sourceProvider: "bitbucket-server" as const,
    sourceApiUrl: "https://api.bitbucket.org/2.0",
  },
])("skips ineligible routes before reading any profile", (route) => {
  const read = mock(() => null);
  expect(planGhesImports({ ...route, items: [repo("apps/one")] }, read)).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

test.each([
  { limit: "count", first: 45, second: 10, bytes: 1 },
  { limit: "size", first: 9, second: 2, bytes: 2e9 },
])(
  "keeps a project together when the current import lacks room by $limit",
  ({ first, second, bytes }) => {
    const paths = (project: string, count: number) =>
      Array.from({ length: count }, (_, i) => `${project}/r${count - i}`);
    const a = paths("a", first);
    const b = paths("b", second);
    const plan = planGhesImports({ ...gitlab, items: [...b, ...a].map(repo) }, () => bytes);
    expect(plan?.imports.map((group) => group.repositories.map((item) => item.sourceRepo))).toEqual(
      [a, b],
    );
  },
);
