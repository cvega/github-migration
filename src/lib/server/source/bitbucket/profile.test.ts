import { describe, expect, test } from "bun:test";
import type { SourceNamespaceInventory } from "$lib/server/source/inventory";
import { mappingKey } from "$lib/source/mapping-key";
import { BitbucketServerClient } from "./client";
import { collectBitbucketIdentities } from "./identities";
import {
  BITBUCKET_BRANCHES_SCOPE,
  BITBUCKET_COMMITS_SCOPE,
  BITBUCKET_FORKS_SCOPE,
  BITBUCKET_PULL_REQUESTS_SCOPE,
  BITBUCKET_TAGS_SCOPE,
  collectBitbucketBranchMetric,
  collectBitbucketCommitMetric,
  collectBitbucketProfileEnrichment,
} from "./profile";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientWithResponses(responses: Response[]) {
  const calls: URL[] = [];
  const inits: RequestInit[] = [];
  const client = new BitbucketServerClient({
    baseUrl: "https://bitbucket.example.com",
    username: "migration-user",
    password: "secret-password",
    maxRetries: 0,
    fetch: async (input, init) => {
      calls.push(new URL(input.toString()));
      if (init) inits.push(init);
      const response = responses.shift();
      if (!response) throw new Error("unexpected fetch");
      return response;
    },
  });
  return { calls, client, inits };
}

function page(values: unknown[], extra: Record<string, unknown> = {}): Response {
  return jsonResponse({ values, isLastPage: true, ...extra });
}

function inventory(): SourceNamespaceInventory {
  const unavailable = { kind: "unavailable", reason: "not-reported" } as const;
  return {
    version: 1,
    provider: "bitbucket-server",
    sourceApiUrl: "https://bitbucket.example.com/rest/api/1.0",
    namespace: "PC",
    projectCount: { kind: "exact", value: 1 },
    projects: [
      {
        provider: "bitbucket-server",
        sourceId: "7",
        path: "PC/service-api",
        name: "Service API",
        visibility: "private",
        archived: false,
        defaultBranch: "main",
        lastActivityAt: null,
        repositorySizeBytes: { kind: "exact", value: 128 },
        storageSizeBytes: { kind: "exact", value: 128 },
        lfsObjectsSizeBytes: unavailable,
        packagesSizeBytes: unavailable,
        wikiSizeBytes: unavailable,
        uploadsSizeBytes: unavailable,
        jobArtifactsSizeBytes: unavailable,
        pipelineArtifactsSizeBytes: unavailable,
        snippetsSizeBytes: unavailable,
        containerRegistrySizeBytes: unavailable,
        providerDetails: { provider: "bitbucket-server" },
      },
    ],
  };
}

describe("Bitbucket repository profile metrics", () => {
  test("uses withCounts for commits reachable from the default branch", async () => {
    const { calls, client } = clientWithResponses([page([{}], { totalCount: 1 })]);

    const metric = await collectBitbucketCommitMetric(
      client,
      { path: "PC/service-api", defaultBranch: "main" },
      { nowMs: Date.parse("2026-08-10T12:00:00Z") },
    );

    expect(metric).toEqual({
      provider: "bitbucket-server",
      endpointFamily: "repository-commits",
      collectedAt: "2026-08-10T12:00:00.000Z",
      observation: {
        kind: "exact",
        value: 1,
        basis: "reported",
        scope: BITBUCKET_COMMITS_SCOPE,
      },
    });
    expect(calls[0]?.pathname).toBe("/rest/api/1.0/projects/PC/repos/service-api/commits");
    expect(Object.fromEntries(calls[0]?.searchParams ?? [])).toMatchObject({
      until: "main",
      withCounts: "true",
      limit: "100",
      start: "0",
    });
  });

  test("counts a terminal Data Center page with a null next-page marker", async () => {
    const { client, calls } = clientWithResponses([
      jsonResponse({
        size: 14,
        isLastPage: true,
        totalCount: 14,
        nextPageStart: null,
        start: 0,
        limit: 100,
        values: Array.from({ length: 14 }, () => ({})),
      }),
    ]);
    const result = await collectBitbucketCommitMetric(client, {
      path: "PC/service-api",
      defaultBranch: "main",
    });
    expect(result.observation).toEqual({
      kind: "exact",
      value: 14,
      basis: "reported",
      scope: BITBUCKET_COMMITS_SCOPE,
    });
    expect(calls).toHaveLength(1);
  });

  test.each([3, undefined])(
    "keeps the observed lower bound with nonterminal total %s",
    async (totalCount) => {
      const { client } = clientWithResponses([
        page([{}, {}], {
          start: 0,
          size: 2,
          limit: 2,
          totalCount,
          isLastPage: false,
          nextPageStart: 42,
        }),
      ]);
      expect(
        (
          await collectBitbucketCommitMetric(client, {
            path: "PC/service-api",
            defaultBranch: "main",
          })
        ).observation,
      ).toMatchObject({ kind: "at-least", value: 2, reason: "page-cap" });
    },
  );

  test.each([
    ["missing last-page flag", { values: [], totalCount: 0 }],
    ["nonboolean last-page flag", { values: [], isLastPage: "true", totalCount: 0 }],
    ["missing values", { isLastPage: true, totalCount: 0 }],
    ["nonarray values", { values: {}, isLastPage: true, totalCount: 0 }],
    ["malformed array entries", { values: [null, []], isLastPage: true, totalCount: 2 }],
    ["zero total with a commit", { values: [{}], isLastPage: true, totalCount: 0 }],
    ["terminal total exceeds page length", { values: [{}], isLastPage: true, totalCount: 2 }],
    [
      "terminal page starting after zero",
      { values: [{}], isLastPage: true, totalCount: 1, start: 4 },
    ],
    ["malformed page start", { values: [], isLastPage: true, totalCount: 0, start: "0" }],
    [
      "terminal page with a cursor",
      { values: [{}], isLastPage: true, totalCount: 1, nextPageStart: 1 },
    ],
    [
      "reported size inconsistent with values",
      { values: [{}], isLastPage: true, totalCount: 1, size: 0 },
    ],
    [
      "reported limit below page size",
      { values: [{}, {}], isLastPage: true, totalCount: 2, limit: 1 },
    ],
    [
      "reported limit above requested limit",
      { values: [], isLastPage: true, totalCount: 0, limit: 101 },
    ],
    ["noninteger reported limit", { values: [], isLastPage: true, totalCount: 0, limit: 1.5 }],
    ["nonpositive reported limit", { values: [], isLastPage: true, totalCount: 0, limit: 0 }],
    ["malformed reported limit", { values: [], isLastPage: true, totalCount: 0, limit: "100" }],
    [
      "page above requested limit",
      { values: Array.from({ length: 101 }, () => ({})), isLastPage: true, totalCount: 101 },
    ],
    [
      "nonterminal page starting after zero",
      { values: [{}], isLastPage: false, nextPageStart: 5, start: 4 },
    ],
    [
      "nonterminal total below page length",
      {
        values: [{}],
        isLastPage: false,
        nextPageStart: 1,
        totalCount: 0,
      },
    ],
    ["nonterminal page missing its cursor", { values: [{}], isLastPage: false }],
  ])("reports unavailable for %s", async (_description, response) => {
    const { client } = clientWithResponses([jsonResponse(response)]);

    await expect(
      collectBitbucketCommitMetric(client, { path: "PC/service-api", defaultBranch: "main" }),
    ).resolves.toMatchObject({
      observation: { kind: "unavailable", reason: "malformed" },
    });
  });

  test("reports exact zero for an authoritative empty terminal commit page", async () => {
    const { client } = clientWithResponses([
      page([], { start: 0, size: 0, limit: 100, totalCount: 0 }),
    ]);

    await expect(
      collectBitbucketCommitMetric(client, { path: "PC/service-api", defaultBranch: "main" }),
    ).resolves.toMatchObject({
      observation: { kind: "exact", value: 0, basis: "reported", scope: BITBUCKET_COMMITS_SCOPE },
    });
  });

  test.each([
    ["empty", { size: 0, values: [], isLastPage: true }, "exact"],
    ["nonempty", { size: 1, values: [{}], isLastPage: true }, "unavailable"],
    ["inconsistent", { size: 0, values: [{}], isLastPage: true }, "unavailable"],
  ])("checks branches after a missing default commit when %s", async (_name, branches, kind) => {
    const { client, calls, inits } = clientWithResponses([
      jsonResponse(
        {
          errors: [{ exceptionName: "com.atlassian.bitbucket.commit.NoSuchCommitException" }],
        },
        404,
      ),
      jsonResponse(branches),
    ]);
    const result = await collectBitbucketCommitMetric(client, {
      path: "PC/service-api",
      defaultBranch: "main",
    });
    expect(result.observation).toEqual(
      kind === "exact"
        ? { kind: "exact", value: 0, basis: "reported", scope: BITBUCKET_COMMITS_SCOPE }
        : { kind: "unavailable", reason: "not-found-or-hidden", scope: BITBUCKET_COMMITS_SCOPE },
    );
    expect(calls).toHaveLength(2);
    expect(inits.map((init) => new Headers(init.headers).get("authorization"))).toEqual([
      `Basic ${Buffer.from("migration-user:secret-password").toString("base64")}`,
      `Basic ${Buffer.from("migration-user:secret-password").toString("base64")}`,
    ]);
    expect(calls[1]?.pathname).toBe("/rest/api/1.0/projects/PC/repos/service-api/branches");
    expect(Object.fromEntries(calls[1]?.searchParams ?? [])).toEqual({ limit: "1" });
  });

  test("preserves branch permission denial while checking a missing commit", async () => {
    const { client, calls } = clientWithResponses([
      jsonResponse(
        { errors: [{ exceptionName: "com.atlassian.bitbucket.commit.NoSuchCommitException" }] },
        404,
      ),
      jsonResponse({}, 403),
    ]);
    const result = await collectBitbucketCommitMetric(client, {
      path: "PC/service-api",
      defaultBranch: "main",
    });
    expect(result.observation).toEqual({
      kind: "unavailable",
      reason: "forbidden",
      scope: BITBUCKET_COMMITS_SCOPE,
    });
    expect(calls).toHaveLength(2);
  });

  test.each([
    { errors: [{ exceptionName: "com.atlassian.bitbucket.content.NoSuchPathException" }] },
    { errors: [{ message: "sensitive provider content" }] },
  ])("does not probe branches for an unrelated 404", async (response) => {
    const { client, calls } = clientWithResponses([jsonResponse(response, 404)]);
    const result = await collectBitbucketCommitMetric(client, {
      path: "PC/service-api",
      defaultBranch: "main",
    });
    expect(result.observation).toEqual({
      kind: "unavailable",
      reason: "not-found-or-hidden",
      scope: BITBUCKET_COMMITS_SCOPE,
    });
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("sensitive provider content");
  });

  test("propagates cancellation while checking branches", async () => {
    const controller = new AbortController();
    let calls = 0;
    const client = new BitbucketServerClient({
      baseUrl: "https://bitbucket.example.com",
      username: "migration-user",
      password: "secret-password",
      maxRetries: 0,
      fetch: async (_input, init) => {
        calls++;
        if (calls === 1) {
          return jsonResponse(
            {
              errors: [{ exceptionName: "com.atlassian.bitbucket.commit.NoSuchCommitException" }],
            },
            404,
          );
        }
        controller.abort();
        throw init?.signal?.reason;
      },
    });
    await expect(
      collectBitbucketCommitMetric(
        client,
        { path: "PC/service-api", defaultBranch: "main" },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ status: 0 });
    expect(calls).toBe(2);
  });
  test.each([
    ["an empty repository", { values: [], isLastPage: true, size: 0 }, 0],
    ["a single page", { values: [{}, {}], isLastPage: true, size: 2 }, 2],
  ])("counts %s whose terminal page omits totalCount", async (_description, response, value) => {
    const { client } = clientWithResponses([jsonResponse(response)]);

    await expect(
      collectBitbucketCommitMetric(client, { path: "PC/service-api", defaultBranch: "main" }),
    ).resolves.toMatchObject({
      observation: { kind: "exact", value, basis: "reported", scope: BITBUCKET_COMMITS_SCOPE },
    });
  });

  test("does not invent a commit zero when the default branch is unknown", async () => {
    const { client, calls } = clientWithResponses([]);

    await expect(
      collectBitbucketCommitMetric(client, {
        path: "PC/empty",
        defaultBranch: null,
      }),
    ).resolves.toMatchObject({
      observation: { kind: "unavailable", reason: "not-reported" },
    });
    expect(calls).toHaveLength(0);
  });

  test("preserves malformed and forbidden commit observations", async () => {
    const malformed = clientWithResponses([page([], { totalCount: "zero" })]).client;
    await expect(
      collectBitbucketCommitMetric(malformed, {
        path: "PC/service-api",
        defaultBranch: "main",
      }),
    ).resolves.toMatchObject({
      observation: { kind: "unavailable", reason: "malformed" },
    });

    const forbidden = clientWithResponses([new Response(null, { status: 401 })]).client;
    await expect(
      collectBitbucketCommitMetric(forbidden, {
        path: "PC/service-api",
        defaultBranch: "main",
      }),
    ).resolves.toMatchObject({
      observation: { kind: "unavailable", reason: "forbidden" },
    });
  });

  test("enumerates cursor pages and preserves branch permission denial", async () => {
    const { client, calls } = clientWithResponses([
      jsonResponse({ values: [{}, {}], isLastPage: false, nextPageStart: 7 }),
      page([{}]),
    ]);

    await expect(
      collectBitbucketBranchMetric(client, { path: "PC/service-api" }),
    ).resolves.toMatchObject({
      observation: { kind: "exact", value: 3, basis: "enumerated" },
    });
    expect(calls[1]?.searchParams.get("start")).toBe("7");

    const forbidden = clientWithResponses([new Response(null, { status: 403 })]).client;
    await expect(
      collectBitbucketBranchMetric(forbidden, { path: "PC/service-api" }),
    ).resolves.toMatchObject({
      observation: { kind: "unavailable", reason: "forbidden" },
    });
  });

  test("collects all five metrics sequentially with explicit pull-request filters", async () => {
    const { client, calls } = clientWithResponses([
      page([{ committerTimestamp: 1000 }], { totalCount: 1 }),
      page([{ state: "OPEN", createdDate: 2000, updatedDate: 3000 }]),
      page([{}, {}]),
      page([{}]),
      page([]),
    ]);

    const enrichment = await collectBitbucketProfileEnrichment(client, inventory(), {
      concurrency: 1,
      nowMs: Date.parse("2026-08-10T12:00:00Z"),
    });

    expect(enrichment).toMatchObject({
      version: 2,
      provider: "bitbucket-server",
      namespace: "PC",
      projects: [
        {
          sourceId: "7",
          path: "PC/service-api",
          activity: {
            defaultBranch: "main",
            tipCommittedAt: "1970-01-01T00:00:01.000Z",
            review: {
              open: 1,
              merged: 0,
              declined: 0,
              oldestOpenCreatedAt: "1970-01-01T00:00:02.000Z",
              latestUpdatedAt: "1970-01-01T00:00:03.000Z",
            },
          },
          metrics: {
            commits: {
              observation: { kind: "exact", value: 1, scope: BITBUCKET_COMMITS_SCOPE },
            },
            pullRequests: {
              observation: {
                kind: "exact",
                value: 1,
                scope: BITBUCKET_PULL_REQUESTS_SCOPE,
              },
            },
            branches: {
              observation: { kind: "exact", value: 2, scope: BITBUCKET_BRANCHES_SCOPE },
            },
            tags: {
              observation: { kind: "exact", value: 1, scope: BITBUCKET_TAGS_SCOPE },
            },
            forks: {
              observation: { kind: "exact", value: 0, scope: BITBUCKET_FORKS_SCOPE },
            },
          },
        },
      ],
    });
    expect(calls.map((call) => call.pathname)).toEqual([
      "/rest/api/1.0/projects/PC/repos/service-api/commits",
      "/rest/api/1.0/projects/PC/repos/service-api/pull-requests",
      "/rest/api/1.0/projects/PC/repos/service-api/branches",
      "/rest/api/1.0/projects/PC/repos/service-api/tags",
      "/rest/api/1.0/projects/PC/repos/service-api/forks",
    ]);
    expect(Object.fromEntries(calls[1]?.searchParams ?? [])).toMatchObject({
      direction: "INCOMING",
      state: "ALL",
    });
    expect(calls[2]?.searchParams.get("details")).toBe("false");
  });

  test("derives PR extrema across pages without treating closed PRs as open", async () => {
    const { client, calls } = clientWithResponses([
      page([]),
      page(
        [
          { state: "OPEN", createdDate: 3000, updatedDate: 5000 },
          { state: "MERGED", createdDate: 0, updatedDate: 7000 },
        ],
        { isLastPage: false, nextPageStart: 5 },
      ),
      page([
        { state: "OPEN", createdDate: 1000, updatedDate: 2000 },
        { state: "DECLINED", updatedDate: 4000 },
      ]),
      page([]),
      page([]),
      page([]),
    ]);
    const profile = await collectBitbucketProfileEnrichment(client, inventory());
    expect(profile.projects[0]?.activity?.review).toEqual({
      open: 2,
      merged: 1,
      declined: 1,
      oldestOpenCreatedAt: new Date(1000).toISOString(),
      latestUpdatedAt: new Date(7000).toISOString(),
    });
    expect(calls).toHaveLength(6);
  });

  test("distinguishes empty, malformed and hidden review observations", async () => {
    for (const [response, expected] of [
      [
        page([]),
        { open: 0, merged: 0, declined: 0, oldestOpenCreatedAt: null, latestUpdatedAt: null },
      ],
      [
        page([
          { state: "OPEN", createdDate: "bad", updatedDate: 1e15 },
          { state: "OPEN", createdDate: 1, updatedDate: 1 },
        ]),
        { open: 2, merged: 0, declined: 0, oldestOpenCreatedAt: null, latestUpdatedAt: null },
      ],
      [page([{ state: "UNKNOWN" }]), null],
      [new Response(null, { status: 403 }), null],
    ] as const) {
      const { client } = clientWithResponses([page([]), response, page([]), page([]), page([])]);
      const profile = await collectBitbucketProfileEnrichment(client, inventory());
      expect(profile.projects[0]?.activity?.review).toEqual(expected);
    }
  });

  test("bounds repository workers while preserving inventory order", async () => {
    const sourceInventory = inventory();
    const firstProject = sourceInventory.projects[0];
    if (!firstProject) throw new Error("fixture project missing");
    sourceInventory.projectCount = { kind: "exact", value: 3 };
    sourceInventory.projects = [
      firstProject,
      { ...firstProject, sourceId: "8", path: "PC/web-client", name: "Web Client" },
      { ...firstProject, sourceId: "9", path: "PC/worker", name: "Worker" },
    ];
    let active = 0;
    let maximumActive = 0;
    const callsByRepository = new Map<string, string[]>();
    const client = new BitbucketServerClient({
      baseUrl: "https://bitbucket.example.com",
      username: "migration-user",
      password: "secret-password",
      maxRetries: 0,
      fetch: async (input) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        active -= 1;
        const url = new URL(input.toString());
        const match = url.pathname.match(/\/repos\/([^/]+)\/([^/]+)$/);
        if (!match) throw new Error(`unexpected path ${url.pathname}`);
        const [, repository, collection] = match;
        callsByRepository.set(repository ?? "", [
          ...(callsByRepository.get(repository ?? "") ?? []),
          collection ?? "",
        ]);
        return collection === "commits" ? page([{}], { totalCount: 1 }) : page([]);
      },
    });

    const enrichment = await collectBitbucketProfileEnrichment(client, sourceInventory, {
      concurrency: 2,
    });

    expect(maximumActive).toBe(2);
    expect(enrichment.projects.map((project) => project.path)).toEqual([
      "PC/service-api",
      "PC/web-client",
      "PC/worker",
    ]);
    for (const calls of callsByRepository.values()) {
      expect(calls).toEqual(["commits", "pull-requests", "branches", "tags", "forks"]);
    }
  });
});

describe("Data Center profile identities", () => {
  const user = (name: string, slug = name) => ({
    name,
    slug,
    displayName: name,
    emailAddress: `${slug}@example.test`,
  });
  const member = (name: string, permission = "PROJECT_READ") => ({
    user: user(name),
    permission,
  });
  const group = (name: string, permission = "PROJECT_READ") => ({ group: { name }, permission });
  const pr = {
    id: 12,
    state: "OPEN",
    author: { user: { ...user("jane@work", "jane_work"), active: false } },
    reviewers: [
      { ...member("requested"), status: "UNAPPROVED" },
      { ...member("stale"), status: "APPROVED" },
    ],
    participants: [member("participant-only")],
  };
  const denied = () => jsonResponse({}, 403);

  test("retains the readers project grant on both selected repositories with repository overrides", async () => {
    const input = inventory();
    input.projects.push({ ...input.projects[0]!, path: "PC/second", sourceId: "8" });
    input.projectCount = { kind: "exact", value: 2 };
    const responses = [page([user("migration-user")]), page([])];
    for (const permission of [null, "REPO_WRITE"]) {
      responses.push(
        page([]),
        page([]),
        page([
          { group: { name: "readers" }, permission: "PROJECT_READ" },
          { group: { name: "ops" }, permission: "PROJECT_READ" },
        ]),
        page([{ name: "Readers" }]),
        page([{ name: "Ops" }]),
        page(permission ? [{ group: { name: "Ops" }, permission }] : []),
        page([{ groups: ["branch-only"] }]),
        page([]),
        page([]),
        page([]),
        page([]),
        page([]),
      );
    }
    const { client } = clientWithResponses(responses);
    const records = await collectBitbucketIdentities(client, input, {});
    for (const [id, permission] of [
      ["7", "pull"],
      ["8", "push"],
    ] as const) {
      expect(records.get(id)?.teamGrants).toEqual({
        kind: "exact",
        records: [
          { sourceIdentity: mappingKey(client.apiUrl, "Readers"), permission: "pull" },
          { sourceIdentity: mappingKey(client.apiUrl, "Ops"), permission },
        ],
      });
    }
  });

  test("preserves team identity when a named permission is missing", async () => {
    const { client } = clientWithResponses([
      page([user("migration-user")]),
      page([]),
      page([]),
      page([]),
      page([{ group: { name: "Readers" } }]),
      page([{ name: "Readers" }]),
      page([]),
      page([]),
      page([]),
      page([]),
      page([]),
    ]);
    const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
    expect(record?.teams).toMatchObject({ kind: "exact", records: [{ displayName: "Readers" }] });
    expect(record?.teamGrants).toEqual({ kind: "unavailable", reason: "malformed" });
  });

  test("withholds effective levels when repository permissions are incomplete", async () => {
    const { client } = clientWithResponses([
      page([user("migration-user")]),
      page([]),
      page([]),
      page([]),
      page([{ group: { name: "readers" }, permission: "PROJECT_ADMIN" }]),
      page([{ name: "Readers" }]),
      denied(),
      page([]),
      page([]),
      page([]),
      page([]),
    ]);
    const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
    expect(record?.teamGrants).toEqual({ kind: "at-least" });
  });

  test("collects the accounts and teams carried by the pinned exporter", async () => {
    const { client, calls, inits } = clientWithResponses([
      page([user("migration-user")]),
      page([]),
      page([member("project")]),
      page([member("collaborator")]),
      page([group("project_read_access"), group("deleted")]),
      page([{ name: "PROJECT_READ_ACCESS" }]),
      page([]),
      page([group("release team", "REPO_READ")]),
      page([{ name: "Release Team" }]),
      page([
        { type: "read-only", groups: [], users: [user("restriction-only"), user("approver")] },
        { type: "fast-forward-only", groups: ["Branch Team"], users: [] },
      ]),
      page([user("access-member")]),
      page([user("release-member")]),
      page([user("branch-member")]),
      page([
        pr,
        { ...pr, id: 13 },
        {
          ...pr,
          id: 14,
          state: "MERGED",
          reviewers: [{ ...member("closed-reviewer"), status: "UNAPPROVED" }],
        },
      ]),
      page([{ id: "commit" }]),
      page([
        {
          action: "COMMENTED",
          user: user("thread-actor"),
          comment: {
            author: { ...user("commenter"), active: false },
            comments: [
              {
                author: { ...user("thread-reply"), active: true },
                comments: [{ author: { ...user("nested"), active: "false" }, comments: [] }],
              },
            ],
          },
        },
        {
          action: "COMMENTED",
          user: user("diff-reviewer"),
          commentAnchor: {},
          diff: {},
          comment: {
            author: user("inline-author"),
            comments: [],
          },
        },
        { action: "DECLINED", user: user("decliner") },
        { action: "REOPENED", user: user("reopener") },
        { action: "MERGED", user: user("merger") },
        { action: "APPROVED", user: user("approver") },
        { action: "UNAPPROVED", user: user("unapprover") },
        { action: "UPDATED", user: user("editor") },
      ]),
      jsonResponse({}, 404),
      page([{ id: "commit" }]),
      page([]),
      page([{ latestCommit: "aa" }], { isLastPage: false, nextPageStart: 51 }),
      page([{ id: "aa", parents: [{ id: "bb" }], properties: { commentCount: 5 } }], {
        isLastPage: false,
        nextPageStart: 32,
      }),
      jsonResponse({
        diffs: [
          { source: { toString: "old.ts" }, destination: { toString: "src/new file.ts" } },
          { destination: { toString: "image.png" } },
        ],
      }),
      jsonResponse({
        diffs: [
          {
            lineComments: [{ author: user("commit-line"), comments: [] }],
            fileComments: [
              {
                author: user("commit-file"),
                comments: [{ author: user("commit-reply"), comments: [] }],
              },
            ],
          },
        ],
      }),
      jsonResponse({
        diffs: [
          {
            binary: true,
            fileComments: [{ author: user("binary-only"), comments: [] }],
          },
        ],
      }),
      page([{ id: "bb", parents: [], author: user("raw-git-author") }]),
      page([{ latestCommit: "cc" }]),
      page([{ id: "aa", parents: [{ id: "bb" }], properties: { commentCount: 5 } }]),
    ]);
    const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
    const names = [
      "migration-user",
      "project",
      "collaborator",
      "access-member",
      "release-member",
      "branch-member",
      "jane_work",
      "requested",
      "commenter",
      "thread-reply",
      "nested",
      "inline-author",
      "diff-reviewer",
      "decliner",
      "reopener",
      "merger",
      "approver",
      "unapprover",
      "commit-line",
      "commit-file",
      "commit-reply",
    ];
    expect(record?.people).toEqual({
      kind: "exact",
      records: names.map((login) => ({
        login,
        displayName: login === "jane_work" ? "jane@work" : login,
        sourceIdentity: mappingKey(client.apiUrl, login),
        sourceState: ["jane_work", "commenter"].includes(login)
          ? "left"
          : login === "thread-reply"
            ? "active"
            : "unknown",
        email: `${login}@example.test`,
      })),
    });
    expect(record?.teams).toEqual({
      kind: "exact",
      records: [
        "PROJECT_READ_ACCESS",
        "Release Team",
        "Branch Team",
        "project_read_access (2)",
      ].map((displayName) => ({
        sourceIdentity: mappingKey(client.apiUrl, displayName),
        displayName,
      })),
    });
    expect(calls[9]?.pathname).toBe(
      "/rest/branch-permissions/2.0/projects/PC/repos/service-api/restrictions",
    );
    expect(calls.slice(10, 13).map((url) => url.searchParams.get("context"))).toEqual([
      "PROJECT_READ_ACCESS",
      "Release Team",
      "Branch Team",
    ]);
    expect(calls[13]?.searchParams.get("state")).toBe("ALL");
    expect(calls[14]?.searchParams.get("limit")).toBe("1");
    expect(calls.some((url) => url.pathname.endsWith("/13/activities"))).toBe(false);
    expect(
      calls
        .filter((url) => url.pathname.includes("/commits/aa/diff"))
        .map((url) => [
          url.pathname.split("/diff")[1],
          url.searchParams.get("since"),
          url.searchParams.get("withComments"),
        ]),
    ).toEqual([
      ["", "bb", "true"],
      ["/src/new%20file.ts", "bb", "true"],
      ["/image.png", "bb", "true"],
    ]);
    expect(
      calls
        .filter((url) => url.pathname.endsWith("/branches"))
        .map((url) => url.searchParams.get("start")),
    ).toEqual(["0", "51"]);
    expect(
      calls
        .filter((url) => url.searchParams.has("until"))
        .map((url) => [url.searchParams.get("until"), url.searchParams.get("start")]),
    ).toEqual([
      ["aa", "0"],
      ["aa", "32"],
      ["cc", "0"],
    ]);
    expect(inits.every((init) => init.method === "GET")).toBe(true);
  });

  test.each([true, false])(
    "retains partial paged PR evidence and conflicting active=%s sightings",
    async (first) => {
      const sighting = (active: boolean) => ({
        ...pr,
        author: { user: { ...pr.author.user, active } },
      });
      const { client, calls } = clientWithResponses([
        page([user("migration-user")]),
        denied(),
        denied(),
        denied(),
        denied(),
        denied(),
        denied(),
        page([sighting(first)], { isLastPage: false, nextPageStart: 60 }),
        page([{ id: "commit" }]),
        page([{ action: "APPROVED", user: user("approver") }], {
          isLastPage: false,
          nextPageStart: 15,
        }),
        denied(),
        page([{ ...sighting(!first), id: 13 }]),
        page([{ id: "commit" }]),
        page([{ action: "COMMENTED", comment: { author: user("second-page"), comments: [] } }]),
        page([]),
      ]);
      const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
      expect(record?.people).toEqual({
        kind: "at-least",
        records: ["migration-user", "jane_work", "requested", "approver", "second-page"].map(
          (login) => ({
            login,
            sourceState: "unknown",
            displayName: login === "jane_work" ? "jane@work" : login,
            sourceIdentity: mappingKey(client.apiUrl, login),
          }),
        ),
      });
      expect(record?.teams).toEqual({ kind: "unavailable", reason: "forbidden" });
      expect(record?.teamGrants).toEqual({ kind: "unavailable", reason: "forbidden" });
      expect(calls[10]?.searchParams.get("start")).toBe("15");
      expect(calls[11]?.searchParams.get("start")).toBe("60");
    },
  );

  test("does not guess generated names when an access group cannot be resolved", async () => {
    const { client } = clientWithResponses([
      page([user("migration-user")]),
      page([]),
      page([member("project")]),
      page([]),
      page([group("project_read_access")]),
      denied(),
      page([]),
      page([{ type: "pull-request-only", groups: ["visible"], users: [] }]),
      page([user("visible-member")]),
      page([]),
      page([]),
    ]);
    const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
    expect(record?.teams).toEqual({
      kind: "at-least",
      records: [{ displayName: "visible", sourceIdentity: mappingKey(client.apiUrl, "visible") }],
    });
  });

  test("retains visible commit comment evidence across truncated and forbidden diffs", async () => {
    const { client } = clientWithResponses([
      page([user("migration-user")]),
      page([]),
      page([]),
      page([]),
      page([]),
      page([]),
      page([]),
      page([]),
      page([{ latestCommit: "aa" }]),
      page([{ id: "aa", parents: [], properties: { commentCount: 2 } }]),
      jsonResponse({
        diffs: [{ destination: { toString: "denied.ts" } }, { source: { toString: "removed.ts" } }],
      }),
      denied(),
      jsonResponse({
        truncated: true,
        diffs: [
          {
            fileComments: [{ author: user("visible"), comments: [] }],
          },
        ],
      }),
    ]);
    const record = (await collectBitbucketIdentities(client, inventory(), {})).get("7");
    expect(record?.people).toMatchObject({
      kind: "at-least",
      records: [{ login: "migration-user" }, { login: "visible" }],
    });
    expect(record?.teams).toEqual({ kind: "exact", records: [] });
  });
});
