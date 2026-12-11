import { afterEach, expect, spyOn, test } from "bun:test";
import { createSingleClient } from "$lib/server/core/github";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { probeGhesName, probeSourceRepository } from "./repository-probes";

const gitlab = "https://gitlab.example/api/v4";
const bitbucket = "https://bitbucket.example/rest/api/1.0";
const original = new Map<string, string | undefined>();
function settings(values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    original.set(key, process.env[key]);
    process.env[key] = value;
  }
}
afterEach(() => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  original.clear();
});

test.each([
  ["gitlab", gitlab, "group/sub/tool", "/projects/group%2Fsub%2Ftool/repository/branches", []],
  [
    "gitlab",
    "https://gitlab.com/api/v4",
    "group/tool",
    "/projects/group%2Ftool/repository/branches",
    [],
  ],
  [
    "bitbucket-server",
    bitbucket,
    "PROJECT/tool",
    "/projects/PROJECT/repos/tool/branches",
    { values: [] },
  ],
  [
    "bitbucket-server",
    BITBUCKET_CLOUD_API_URL,
    "workspace/tool",
    "/repositories/workspace/tool/refs/branches",
    { values: [] },
  ],
] as const)(
  "probes %s at %s through the configured read credential",
  async (provider, api, path, endpoint, page) => {
    settings({
      GITLAB_SOURCE_URL: gitlab,
      GITLAB_SOURCE_TOKEN: "fixture",
      GITLAB_SOURCE_GROUPS: "group",
      GITLAB_CLOUD_SOURCE_TOKEN: "fixture",
      GITLAB_CLOUD_SOURCE_GROUPS: "group",
      BITBUCKET_SOURCE_URL: bitbucket,
      BITBUCKET_SOURCE_USERNAME: "operator",
      BITBUCKET_SOURCE_TOKEN: "fixture",
      BITBUCKET_SOURCE_PROJECTS: "PROJECT",
      BITBUCKET_CLOUD_SOURCE_WORKSPACE: "workspace",
      BITBUCKET_CLOUD_SOURCE_USERNAME: "user@example.org",
      BITBUCKET_CLOUD_SOURCE_TOKEN: "fixture",
      BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
    });
    let status = 200;
    let body: unknown = page;
    const calls: string[] = [];
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = new Request(input, init);
          calls.push(`${req.method} ${req.url.split("?")[0]}`);
          expect(req.headers.has("authorization") || req.headers.has("private-token")).toBe(true);
          return Response.json(body, { status });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    try {
      const probe = () => probeSourceRepository(provider, api, path);
      expect(await probe()).toBe("readable");
      body = { message: "private fixture details" };
      expect(await probe()).toBe("unavailable");
      status = 404;
      expect(await probe()).toBe("unreadable");
      expect(calls).toEqual(Array(3).fill(`GET ${api}${endpoint}`));
      expect(await probeSourceRepository(provider, api, "wrong/tool")).toBe("unavailable");
      expect(await probeSourceRepository(provider, "https://elsewhere.example", path)).toBe(
        "unavailable",
      );
      expect(calls).toHaveLength(3);
    } finally {
      transport.mockRestore();
    }
  },
);

test.each([
  [200, "repo", "admin", "taken"],
  [404, "repo", "admin", "available"],
  [404, "public_repo", "admin", "unavailable"],
  [404, "repo", "member", "unavailable"],
  [403, "repo", "admin", "unavailable"],
] as const)("GHES status %i with %s and role %s yields %s", async (status, scope, role, result) => {
  const paths: string[] = [];
  const client = createSingleClient({ token: "fixture" }, "https://ghes.example/api/v3", {
    fetch: async (input, init) => {
      const req = new Request(input, init);
      paths.push(`${req.method} ${new URL(req.url).pathname}`);
      return req.url.endsWith("/repos/org/tool")
        ? Response.json(
            status === 200 ? { full_name: "org/tool" } : { message: "private details" },
            { status },
          )
        : Response.json(
            { role, state: "active", organization: { login: "org" } },
            { headers: { "x-oauth-scopes": scope } },
          );
    },
  });
  expect(await probeGhesName(client, "org", "tool")).toBe(result);
  expect(paths).toEqual(
    status === 404
      ? ["GET /api/v3/repos/org/tool", "GET /api/v3/user/memberships/orgs/org"]
      : ["GET /api/v3/repos/org/tool"],
  );
});

test.each([
  [200, { full_name: "another/repo" }, 0],
  [200, { message: "incomplete response" }, 0],
  [404, { organization: { login: "another" }, role: "admin", state: "active" }, 200],
  [404, { organization: { login: "org" }, role: "admin", state: "pending" }, 200],
  [404, { message: "lookup denied" }, 403],
] as const)(
  "inconclusive GHES repository or organization reads stay unavailable",
  async (status, body, membershipStatus) => {
    const client = createSingleClient({ token: "fixture" }, "https://ghes.example/api/v3", {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        expect(request.redirect).toBe("manual");
        const membership = request.url.endsWith("/user/memberships/orgs/org");
        return Response.json(body, {
          status: membership ? membershipStatus : status,
          headers: { "x-oauth-scopes": "repo" },
        });
      },
    });
    expect(await probeGhesName(client, "org", "tool")).toBe("unavailable");
  },
);

test.each(["..", ".", "another/tool", "not a name", ""])(
  "invalid target name %j has no availability evidence",
  async (repo) => {
    const requests: string[] = [];
    const client = createSingleClient({ token: "fixture" }, "https://ghes.example/api/v3", {
      fetch: async (input) => {
        requests.push(String(input));
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    expect(await probeGhesName(client, "org", repo)).toBe("unavailable");
    expect(requests).toEqual([]);
  },
);
