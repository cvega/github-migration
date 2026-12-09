import { expect, test } from "bun:test";
import { mappingKey } from "$lib/source/mapping-key";
import { GitLabClient } from "./client";
import { collectGitLabIdentities } from "./identities";

const account = (username: string) => ({ username });
const project = { namespace: { kind: "group", full_path: "org/dev" } };

async function collect(
  response: (path: string, page: string | null) => Response,
  baseUrl = "https://gitlab.com",
  apiCallCeiling = 30,
  signal?: AbortSignal,
) {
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
      return response(url.pathname.slice("/api/v4".length), url.searchParams.get("page"));
    },
  });
  const result = await collectGitLabIdentities(
    client,
    { projects: [{ sourceId: "7" }] },
    {
      apiCallCeiling,
      signal,
    },
  );
  return { records: result.get("7"), calls };
}

test.each([
  ["https://gitlab.example", true],
  ["https://gitlab.com", false],
] as const)(
  "collects paginated GitLab actor and exporter team evidence on %s",
  async (base, admin) => {
    const routes: Record<string, unknown> = {
      "/user": { ...account("exporter"), is_admin: admin },
      "/projects/7": project,
      "/projects/7/members": [
        { ...account("alice"), name: "Alice", email: "alice@example.test", access_level: 30 },
        { ...account("project_7_bot_build"), access_level: 30 },
        { ...account("skipped-collaborator"), access_level: 0 },
      ],
      "/groups/org%2Fdev/members/all": [
        { ...account("developer"), membership_state: "active", access_level: 30 },
        { ...account("owner"), state: "active", access_level: 50 },
        { ...account("co-owner"), state: "active", access_level: 50 },
        { ...account("skipped-invitation"), state: "awaiting", access_level: 20 },
        { ...account("active-unmapped"), state: "active", access_level: 0 },
      ],
      "/projects/7/issues/11/notes": [{ author: account("issue-commenter") }],
      "/projects/7/issues/12/notes": [],
      "/projects/7/merge_requests": [
        {
          iid: 13,
          author: account("mr-author"),
          assignee: account("mr-assignee"),
          assignees: [account("another-assignee")],
          reviewers: [account("group_7_bot_review")],
          merge_user: account("merger"),
          merged_by: account("stale-merger"),
        },
        {
          iid: 14,
          author: account("alice"),
          merged_by: account("legacy-merger"),
        },
      ],
      "/projects/7/merge_requests/13/notes": [{ author: account("review-commenter") }],
      "/projects/7/merge_requests/13/approvals": { approved_by: [{ user: account("approver") }] },
      "/projects/7/merge_requests/14/notes": [],
      "/projects/7/merge_requests/14/approvals": { approved_by: [] },
    };
    const { records, calls } = await collect((path, page) => {
      if (path === "/projects/7/issues") {
        return page === "1"
          ? Response.json(
              [{ iid: 11, author: account("alice"), assignee: account("issue-assignee") }],
              {
                headers: {
                  Link: '<https://other.example/api/v4/projects/7/issues?page=2>; rel="next"',
                },
              },
            )
          : Response.json([{ iid: 12, author: account("second-page-author") }]);
      }
      if (!(path in routes)) throw new Error(`Unexpected path ${path}`);
      return Response.json(routes[path]);
    }, base);

    expect(
      calls
        .filter((url) => url.pathname.endsWith("/issues"))
        .map((url) => Object.fromEntries(url.searchParams)),
    ).toEqual(
      [1, 2].map((page) => ({
        scope: "all",
        state: "all",
        sort: "desc",
        order_by: "created_at",
        per_page: "100",
        page: String(page),
      })),
    );
    expect(records?.teams).toEqual({
      kind: "exact",
      records: ["Write", "Admin"].map((permission) => ({
        sourceIdentity: mappingKey(`${base}/api/v4`, `org-dev/teams/org-dev+${permission}+Access`),
        displayName: `org-dev ${permission} Access`,
      })),
    });
    const people = records?.people;
    if (people?.kind !== "at-least") throw new Error("Expected incomplete commit comment coverage");
    expect(people.records.map((p) => p.login).sort()).toEqual([
      "active-unmapped",
      "alice",
      "another-assignee",
      "approver",
      "co-owner",
      "developer",
      "exporter",
      "group_7_bot_review",
      "issue-assignee",
      "issue-commenter",
      "legacy-merger",
      "merger",
      "mr-assignee",
      "mr-author",
      "owner",
      "project_7_bot_build",
      "review-commenter",
      "second-page-author",
    ]);
    expect(people.records.find((p) => p.login === "alice")).toEqual({
      displayName: "Alice",
      sourceIdentity: mappingKey(`${base}/api/v4`, "alice"),
      login: "alice",
      ...(admin ? { email: "alice@example.test" } : {}),
    });
    expect(people.records.filter((p) => p.bot).map((p) => p.login)).toEqual([
      "project_7_bot_build",
      "group_7_bot_review",
    ]);
  },
);

test("keeps visible records when a member row is malformed and a later page is forbidden", async () => {
  const { records } = await collect((path, page) => {
    if (path === "/user") return Response.json(account("exporter"));
    if (path === "/projects/7") return Response.json(project);
    if (path === "/groups/org%2Fdev/members/all") {
      return page === "1"
        ? Response.json(
            [{ username: null }, { ...account("reader"), state: "active", access_level: 5 }],
            {
              headers: { "X-Next-Page": "2" },
            },
          )
        : new Response(null, { status: 403 });
    }
    return Response.json([]);
  });
  expect(records?.people).toMatchObject({
    kind: "at-least",
    records: [{ login: "reader" }, { login: "exporter" }],
  });
  expect(records?.teams).toMatchObject({
    kind: "at-least",
    records: [{ displayName: "org-dev Read Access" }],
  });
});

test("makes exhausted evidence unavailable and stops network requests at the ceiling", async () => {
  const { records, calls } = await collect(() => new Response(null, { status: 403 }), undefined, 2);
  expect(calls).toHaveLength(2);
  expect(records).toEqual({
    people: { kind: "unavailable", reason: "forbidden" },
    teams: { kind: "unavailable", reason: "request-budget" },
  });
});

test("collects the personal namespace owner and skips disabled issue and MR endpoints", async () => {
  const { records, calls } = await collect((path) => {
    if (path === "/projects/7")
      return Response.json({
        namespace: { kind: "user", full_path: "owner" },
        issues_enabled: false,
        merge_requests_enabled: false,
      });
    if (path === "/user") return Response.json(account("exporter"));
    return Response.json([]);
  });
  expect(calls).toHaveLength(3);
  expect(records?.people).toMatchObject({
    kind: "at-least",
    records: [{ login: "owner" }, { login: "exporter" }],
  });
  expect(records?.teams).toEqual({ kind: "exact", records: [] });
});

test("propagates cancellation during pagination", async () => {
  const controller = new AbortController();
  await expect(
    collect(
      (path) => {
        if (path === "/user") return Response.json(account("exporter"));
        controller.abort(new Error("cancelled"));
        return Response.json([]);
      },
      undefined,
      30,
      controller.signal,
    ),
  ).rejects.toThrow("cancelled");
});
