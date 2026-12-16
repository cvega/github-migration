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
  "collects only paginated GitLab actor evidence carried by the exporter on %s",
  async (base, admin) => {
    const routes: Record<string, unknown> = {
      "/user": { ...account("exporter"), is_admin: admin },
      "/projects/7": project,
      "/projects/7/members": [
        {
          ...account("alice"),
          name: "Alice",
          state: "active",
          email: "alice@example.test",
          access_level: 30,
        },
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
          author: { ...account("mr-author"), state: "blocked" },
          assignee: { ...account("mr-assignee"), state: "pending" },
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
      "/projects/7/merge_requests/13/notes": [
        { author: { ...account("review-commenter"), state: "deactivated" } },
      ],
      "/projects/7/merge_requests/13/approvals": { approved_by: [{ user: account("approver") }] },
      "/projects/7/merge_requests/14/notes": [],
      "/projects/7/merge_requests/14/approvals": { approved_by: [] },
      "/projects/7/repository/commits/c/comments": [{ author: account("later-commit-commenter") }],
    };
    const { records, calls } = await collect((path, page) => {
      if (path === "/projects/7/issues") {
        return page === "1"
          ? Response.json(
              [
                {
                  iid: 11,
                  author: account("alice"),
                  assignee: account("issue-assignee"),
                  assignees: [account("another-issue-assignee")],
                },
              ],
              {
                headers: {
                  Link: '<https://other.example/api/v4/projects/7/issues?page=2>; rel="next"',
                },
              },
            )
          : Response.json([{ iid: 12, author: account("second-page-author") }]);
      }
      if (path === "/projects/7/repository/commits") {
        return page === "1"
          ? Response.json([{ id: "ab", author_name: "raw-git-author" }], {
              headers: { "X-Next-Page": "2" },
            })
          : Response.json([{ id: "c" }]);
      }
      if (path === "/projects/7/repository/commits/ab/comments") {
        return page === "1"
          ? Response.json([{ author: account("commit-commenter") }], {
              headers: { "X-Next-Page": "2" },
            })
          : Response.json([{ author: account("later-commenter") }, { author: null }]);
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
    const people = records?.people;
    if (people?.kind !== "exact") throw new Error("Expected complete actor coverage");
    expect(people.records.map((p) => p.login).sort()).toEqual([
      "active-unmapped",
      "alice",
      "co-owner",
      "commit-commenter",
      "developer",
      "exporter",
      "issue-assignee",
      "issue-commenter",
      "later-commenter",
      "later-commit-commenter",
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
      sourceState: "active",
      ...(admin ? { email: "alice@example.test" } : {}),
    });
    for (const [login, sourceState] of [
      ["mr-author", "left"],
      ["review-commenter", "left"],
      ["mr-assignee", "unknown"],
      ["exporter", "unknown"],
    ]) {
      expect(people.records.find((p) => p.login === login)).toMatchObject({ sourceState });
    }
    expect(people.records.filter((p) => p.bot).map((p) => p.login)).toEqual([
      "project_7_bot_build",
    ]);
    expect(
      calls.filter((url) => url.pathname.includes("/merge_requests")).map((url) => url.pathname),
    ).toEqual([
      "/api/v4/projects/7/merge_requests",
      "/api/v4/projects/7/merge_requests/13/notes",
      "/api/v4/projects/7/merge_requests/14/notes",
    ]);
  },
);

test.each([
  ["org/dev", "org-dev", "org-dev-write-access", "org-dev-admin-access"],
  ["R_D/QA..Ops", "R_D-QA..Ops", "r_d-qa-ops-write-access", "r_d-qa-ops-admin-access"],
])("uses the pinned exporter team slug for %s", async (fullPath, group, write, admin) => {
  const { records } = await collect((path) => {
    if (path === "/user") return Response.json(account("exporter"));
    if (path === "/projects/7") {
      return Response.json({ namespace: { kind: "group", full_path: fullPath } });
    }
    if (path === `/groups/${encodeURIComponent(fullPath)}/members/all`) {
      return Response.json([
        { ...account("developer"), state: "active", access_level: 30 },
        { ...account("owner"), state: "active", access_level: 50 },
        { ...account("co-owner"), state: "active", access_level: 50 },
      ]);
    }
    return Response.json([]);
  });
  expect(records?.teams).toEqual({
    kind: "exact",
    records: [
      {
        sourceIdentity: mappingKey("https://gitlab.com/api/v4", `${group}/teams/${write}`),
        displayName: `${group} Write Access`,
      },
      {
        sourceIdentity: mappingKey("https://gitlab.com/api/v4", `${group}/teams/${admin}`),
        displayName: `${group} Admin Access`,
      },
    ],
  });
});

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
  expect(records?.gitLabRoles).toEqual({
    kind: "at-least",
    records: [{ sourceIdentity: mappingKey("https://gitlab.com/api/v4", "reader"), level: 5 }],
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
    gitLabRoles: { kind: "unavailable", reason: "forbidden" },
    teams: { kind: "unavailable", reason: "request-budget" },
    gitLabProjectShares: {
      levels: null,
      overlays: { kind: "unavailable", reason: "request-budget" },
    },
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
  expect(calls).toHaveLength(4);
  expect(records?.people).toMatchObject({
    kind: "exact",
    records: [{ login: "owner" }, { login: "exporter" }],
  });
  expect(records?.teams).toEqual({ kind: "exact", records: [] });
});

test("retains commit comment authors when a later comments page is forbidden", async () => {
  const { records } = await collect((path, page) => {
    if (path === "/user") return Response.json(account("exporter"));
    if (path === "/projects/7") return Response.json(project);
    if (path.endsWith("/repository/commits")) return Response.json([{ id: "ab" }]);
    if (path.endsWith("/ab/comments")) {
      return page === "1"
        ? Response.json([{ author: account("visible") }], { headers: { "X-Next-Page": "2" } })
        : new Response(null, { status: 403 });
    }
    return Response.json([]);
  });
  expect(records?.people).toMatchObject({
    kind: "at-least",
    records: [{ login: "exporter" }, { login: "visible" }],
  });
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

test.each([
  ["active", "blocked"],
  ["deactivated", "active"],
])(
  "conflicting %s and %s sightings stay unknown after another explicit sighting",
  async (first, second) => {
    const { records } = await collect((path) => {
      if (path === "/user") return Response.json(account("exporter"));
      if (path === "/projects/7") return Response.json(project);
      if (path.endsWith("/members"))
        return Response.json(
          [first, second, second].map((state) => ({ username: "alice", state, access_level: 30 })),
        );
      return Response.json([]);
    });
    expect(records?.people).toMatchObject({
      records: expect.arrayContaining([
        expect.objectContaining({ login: "alice", sourceState: "unknown" }),
      ]),
    });
  },
);

const sharedProject = {
  ...project,
  issues_enabled: false,
  merge_requests_enabled: false,
  shared_with_groups: [{ group_access_level: 30 }],
};

test.each([
  ["missing", undefined, "not-reported"],
  ["malformed", [{}], "malformed"],
] as const)(
  "keeps %s share metadata separate from identity coverage",
  async (_, shared_with_groups, reason) => {
    const { records, calls } = await collect((path) => {
      if (path === "/user") return Response.json(account("exporter"));
      if (path === "/projects/7") return Response.json({ ...sharedProject, shared_with_groups });
      return Response.json([]);
    });
    expect(records?.gitLabProjectShares).toEqual({
      levels: null,
      overlays: { kind: "unavailable", reason },
    });
    expect(records?.teams.kind).toBe("exact");
    expect(records?.people.kind).toBe("exact");
    expect(calls.some((url) => url.pathname.endsWith("/projects/7/members/all"))).toBeFalse();
  },
);

test.each(["/projects/7/members", "/groups/org%2Fdev/members/all", "/projects/7/members/all"])(
  "does not infer a zero or an overlay when %s is forbidden",
  async (denied) => {
    const { records } = await collect((path) => {
      if (path === "/user") return Response.json(account("exporter"));
      if (path === "/projects/7") return Response.json(sharedProject);
      if (path === denied) return new Response(null, { status: 403 });
      if (path === "/projects/7/members/all")
        return Response.json([{ username: "reader", access_level: 30 }]);
      return Response.json([]);
    });
    expect(records?.gitLabProjectShares).toEqual({
      levels: [30],
      overlays: { kind: "unavailable", reason: "forbidden" },
    });
    if (denied === "/projects/7/members/all") {
      expect(records?.people.kind).toBe("exact");
      expect(records?.teams.kind).toBe("exact");
    }
  },
);

test("keeps only visible increases over the strongest baseline on incomplete effective pages", async () => {
  const { records } = await collect((path, page) => {
    if (path === "/user") return Response.json(account("exporter"));
    if (path === "/projects/7") return Response.json(sharedProject);
    if (path === "/projects/7/members")
      return Response.json([{ username: "direct", access_level: 30 }]);
    if (path.startsWith("/groups/"))
      return Response.json([{ username: "direct", state: "active", access_level: 20 }]);
    if (path === "/projects/7/members/all")
      return page === "1"
        ? Response.json(
            [
              { username: "direct", access_level: 30 },
              { username: "shared", access_level: 20 },
            ],
            { headers: { "X-Next-Page": "2" } },
          )
        : new Response(null, { status: 403 });
    return Response.json([]);
  });
  expect(records?.gitLabRoles).toEqual({
    kind: "at-least",
    records: [{ sourceIdentity: mappingKey("https://gitlab.com/api/v4", "direct"), level: 30 }],
  });
  expect(records?.gitLabProjectShares).toEqual({
    levels: [30],
    overlays: {
      kind: "at-least",
      records: [
        {
          sourceIdentity: mappingKey("https://gitlab.com/api/v4", "shared"),
          baseline: 0,
          effective: 20,
        },
      ],
    },
  });
  expect(records?.people).toMatchObject({
    kind: "exact",
    records: [{ login: "direct" }, { login: "exporter" }],
  });
});

test("exhaustion after identity collection leaves known share levels with unknown impact", async () => {
  const { records, calls } = await collect(
    (path) => {
      if (path === "/user") return Response.json(account("exporter"));
      if (path === "/projects/7") return Response.json(sharedProject);
      return Response.json([]);
    },
    undefined,
    5,
  );
  expect(calls).toHaveLength(5);
  expect(records?.people.kind).toBe("exact");
  expect(records?.teams.kind).toBe("exact");
  expect(records?.gitLabProjectShares).toEqual({
    levels: [30],
    overlays: { kind: "unavailable", reason: "request-budget" },
  });
});

test.each([false, undefined, true])(
  "an empty visible share list cannot prove zero permission increases (is_admin=%s)",
  async (is_admin) => {
    const { records } = await collect((path) => {
      if (path === "/user") return Response.json({ ...account("collector"), is_admin });
      if (path === "/projects/7")
        return Response.json({ ...sharedProject, shared_with_groups: [] });
      return Response.json([]);
    });
    expect(records?.gitLabProjectShares).toEqual({
      levels: [],
      overlays: { kind: "at-least", records: [] },
    });
    expect(records?.people.kind).toBe("exact");
    expect(records?.teams.kind).toBe("exact");
  },
);

test("a visible share and a complete page of visible members cannot rule out hidden increases", async () => {
  const { records } = await collect((path) => {
    if (path === "/user") return Response.json(account("collector"));
    if (path === "/projects/7") return Response.json(sharedProject);
    if (path.endsWith("/members/all"))
      return Response.json([{ username: "reader", state: "active", access_level: 20 }]);
    return Response.json([]);
  });
  expect(records?.gitLabProjectShares).toEqual({
    levels: [30],
    overlays: { kind: "at-least", records: [] },
  });
});
