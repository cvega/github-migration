import { expect, test } from "bun:test";
import { mappingKey } from "$lib/source/mapping-key";
import { GitLabClient } from "./client";
import { collectGitLabIdentities } from "./identities";

async function collect(responses: Response[], baseUrl = "https://gitlab.com", apiCallCeiling = 4) {
  const calls: URL[] = [];
  const client = new GitLabClient({
    baseUrl,
    token: "fixture",
    maxRetries: 0,
    fetch: async (input, init) => {
      expect(init?.method).toBe("GET");
      const url = new URL(input.toString());
      expect(url.origin).toBe(baseUrl);
      calls.push(url);
      const response = responses.shift();
      if (!response) throw new Error("unexpected request");
      return response;
    },
  });
  const inventory = { projects: [{ sourceId: "7" }] };
  const result = await collectGitLabIdentities(client, inventory, { apiCallCeiling });
  return { records: result.get("7"), calls };
}

const author = { username: "alice", name: "Alice", web_url: "https://other.example/alice" };
const mr = {
  author,
  assignees: [{ username: "ben" }],
  reviewers: [{ username: "group_7_bot_ci" }],
  merged_by: { username: "carol" },
};
const members = [{ ...author, email: "alice@example.test" }, { username: "project_3_bot_build" }];
const teams = [{ name: "Dev", full_path: "acme/dev" }];

test.each([
  ["https://gitlab.example", true],
  ["https://gitlab.com", false],
] as const)("collects visible identities on %s", async (base, admin) => {
  const { records, calls } = await collect(
    [
      Response.json({ is_admin: admin }),
      Response.json([mr]),
      Response.json(members),
      Response.json(teams),
    ],
    base,
  );
  expect(calls.map((url) => url.pathname)).toEqual([
    "/api/v4/user",
    "/api/v4/projects/7/merge_requests",
    "/api/v4/projects/7/members/all",
    "/api/v4/projects/7/groups",
  ]);
  expect(Object.fromEntries(calls[1]?.searchParams ?? [])).toMatchObject({
    scope: "all",
    state: "all",
    sort: "desc",
    order_by: "created_at",
    per_page: "100",
    page: "1",
  });
  expect(records?.teams).toEqual({
    kind: "exact",
    records: [{ sourceIdentity: mappingKey(`${base}/api/v4`, "acme/dev"), displayName: "Dev" }],
  });
  const people = records?.people;
  if (people?.kind !== "exact") throw new Error("Expected exact people");
  expect(people.records).toHaveLength(5);
  expect(people.records[0]).toEqual({
    displayName: "Alice",
    sourceIdentity: mappingKey(`${base}/api/v4`, "alice"),
    login: "alice",
    ...(admin ? { email: "alice@example.test" } : {}),
  });
  expect(people.records.filter((p) => p.bot).map((p) => p.login)).toEqual([
    "group_7_bot_ci",
    "project_3_bot_build",
  ]);
  expect(people.records.map((p) => p.login)).toContain("carol");
});

test("caps the MR list at 100 and prefers the current merger field", async () => {
  const { records, calls } = await collect([
    new Response(null, { status: 403 }),
    Response.json(Array(100).fill({ ...mr, merge_user: { username: "merger" } })),
    Response.json([]),
    Response.json([]),
  ]);
  expect(calls).toHaveLength(4);
  expect(records?.people).toMatchObject({ kind: "at-least" });
  if (records?.people.kind === "at-least")
    expect(records.people.records.map((p) => p.login)).toContain("merger");
});

test("preserves missing and empty observations separately", async () => {
  const { records, calls } = await collect(
    [Response.json({}), Response.json([]), new Response(null, { status: 403 })],
    undefined,
    3,
  );
  expect(calls).toHaveLength(3);
  expect(records).toEqual({
    people: { kind: "unavailable", reason: "forbidden" },
    teams: { kind: "unavailable", reason: "request-budget" },
  });
  const empty = await collect([{}, [], [], []].map((v) => Response.json(v)));
  expect(empty.records).toEqual({
    people: { kind: "exact", records: [] },
    teams: { kind: "exact", records: [] },
  });
});
