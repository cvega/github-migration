import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { dispatchProfiles } from "$lib/server/profile/database/queue";
import { profileStore } from "$lib/server/profile/database/schema";
import { stopActiveProfileRuns } from "$lib/server/profile/service";
import { resolveSourceAuth } from "../../core/auth";
import { getCapabilityReport } from "../capabilities";
import { checkMigrationAdmission } from "../migration-policy";
import { queueEnterpriseProfiles } from "../profiles/queue";
import { discoverNamespacePage } from "./namespace-discovery";
import { resolveProfileConnection } from "./profile-connection";
import { profileStarters, startQueuedProfile } from "./profile-starters";
import { createMigrationSourceRuntime } from "./source-runtime";

const values = {
  GHEC_TARGET_TOKEN: "configured",
  GITHUB_SOURCE_URL: "https://gh.example",
  GITHUB_SOURCE_TOKEN: "self",
  GITHUB_CLOUD_SOURCE_TOKEN: "cloud",
  GITHUB_CLOUD_SOURCE_URL: "",
  GITLAB_SOURCE_URL: "https://gl.example",
  GITLAB_SOURCE_TOKEN: "self",
  GITLAB_CLOUD_SOURCE_TOKEN: "cloud",
  BITBUCKET_SOURCE_URL: "https://bb.example",
  BITBUCKET_SOURCE_TOKEN: "self",
  BITBUCKET_SOURCE_USERNAME: "dc",
  BITBUCKET_CLOUD_SOURCE_TOKEN: "cloud",
  BITBUCKET_CLOUD_SOURCE_USERNAME: "cloud@example.invalid",
  BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
  BITBUCKET_CLOUD_SOURCE_WORKSPACE: "",
};
let previous: Record<string, string | undefined>;
beforeEach(() => {
  previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
});
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test.each([
  ["github", "https://api.github.com", "cloud", "https://api.github.com", "token cloud"],
  ["github", "https://gh.example/", "self-hosted", "https://gh.example/api/v3", "token self"],
  ["gitlab", "https://gitlab.com", "cloud", "https://gitlab.com/api/v4", "cloud"],
  ["gitlab", "https://gl.example", "self-hosted", "https://gl.example/api/v4", "self"],
  [
    "bitbucket-server",
    "https://api.bitbucket.org",
    "cloud",
    "https://api.bitbucket.org/2.0",
    `Basic ${btoa("cloud@example.invalid:cloud")}`,
  ],
  [
    "bitbucket-server",
    "https://bb.example",
    "self-hosted",
    "https://bb.example/rest/api/1.0",
    `Basic ${btoa("dc:self")}`,
  ],
] as const)("%s discovers and profiles using %s", async (provider, url, hosting, apiUrl, auth) => {
  const selected = resolveProfileConnection(provider, url);
  expect(selected).toEqual({ hosting, apiUrl });
  const requests: string[][] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const req = new Request(input, init);
    requests.push([
      req.url,
      req.headers.get("authorization") ?? req.headers.get("private-token") ?? "",
    ]);
    return Response.json(provider === "bitbucket-server" ? { values: [], isLastPage: true } : []);
  }) as typeof fetch);
  try {
    initStore(":memory:", [profileStore]);
    await discoverNamespacePage(provider, 0, new AbortController().signal, selected.hosting);
    expect(requests).toEqual([[expect.stringContaining(`${apiUrl}/`), auth]]);
    const run = profileStarters[provider]("shared", selected.hosting);
    expect(run.sourceApiUrl).toBe(apiUrl);
  } finally {
    await stopActiveProfileRuns();
    closeStore();
    network.mockRestore();
  }
});

test("a reopened queue preserves distinct origins and retains a named failure for a removed connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "profile-connections-"));
  const path = join(dir, "profile.db");
  const urls = ["https://gl.example/api/v4", "https://gitlab.com/api/v4"] as const;
  const network = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: RequestInfo | URL,
  ) => Response.json({ full_path: "shared" })) as typeof fetch);
  try {
    initStore(path, [profileStore, authStore]);
    for (const sourceApiUrl of urls) {
      const result = await queueEnterpriseProfiles(
        {
          sourceProvider: "gitlab",
          sourceApiUrl: new URL(sourceApiUrl).origin,
          scope: "enterprise",
          enterprise: "shared",
        },
        new AbortController().signal,
        { authEnabled: false },
      );
      expect(result.data).toMatchObject({ added: 1 });
    }
    closeStore();
    initStore(path, [profileStore, authStore]);
    process.env.GITLAB_SOURCE_URL = "https://replacement.example";
    dispatchProfiles(startQueuedProfile);
    expect(
      getDb().query("SELECT source_api_url,failure FROM profile_queue ORDER BY id").all(),
    ).toEqual([
      { source_api_url: urls[0], failure: expect.stringContaining("GITLAB_SOURCE_*") },
      { source_api_url: urls[1], failure: null },
    ]);
    const dispatched: string[] = [];
    dispatchProfiles((_provider, _org, url) => dispatched.push(url));
    expect(dispatched).toEqual([urls[1]]);
  } finally {
    closeStore();
    network.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changing the GitHub cloud endpoint invalidates its previous origin", () => {
  process.env.GITHUB_CLOUD_SOURCE_URL = "https://api.acme.ghe.com";
  expect(resolveProfileConnection("github", "https://api.acme.ghe.com/")).toEqual({
    apiUrl: "https://api.acme.ghe.com",
    hosting: "cloud",
  });
  expect(() => resolveProfileConnection("github", "https://api.github.com")).toThrow(
    "GITHUB_CLOUD_SOURCE_*",
  );
});

test("a missing Bitbucket Cloud credential setting fails before profile startup", () => {
  delete process.env.BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT;
  expect(() =>
    startQueuedProfile("bitbucket-server", "shared", "https://api.bitbucket.org/2.0"),
  ).toThrow("BITBUCKET_CLOUD_SOURCE_*");
});

test("both configured editions are independently admitted, reported and authenticated", async () => {
  const runtime = createMigrationSourceRuntime();
  const routes = getCapabilityReport().migrations.filter(
    (route) => route.targetProfileId === "ghec",
  );
  expect(routes.map((route) => route.sourceEdition)).toEqual([
    "github-com",
    "ghes",
    "gitlab-com",
    "gitlab-self-managed",
    "bitbucket-cloud",
    "bitbucket-dc",
  ]);
  for (const [url, token] of [
    ["https://api.github.com", "cloud"],
    ["https://gh.example/api/v3", "self"],
  ] as const) {
    expect(checkMigrationAdmission({ sourceApiUrl: url })).toEqual({
      admitted: true,
    });
    expect(resolveSourceAuth(url)).toEqual({ token });
  }
  expect(() => resolveSourceAuth("https://other.example/api/v3")).toThrow("GITHUB_SOURCE_*");
  const requests: string[][] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation((async (url, options) => {
    const req = new Request(url, options);
    requests.push([req.url, req.headers.get("private-token") ?? ""]);
    return Response.json({ export_status: "finished" });
  }) as typeof fetch);
  try {
    for (const [url, token] of [
      ["https://gitlab.com/api/v4", "cloud"],
      ["https://gl.example/api/v4", "self"],
    ] as const) {
      const client = runtime.getGitLabMigrationSourceClient(url);
      await client.getProjectExport("group/widget");
      expect(requests.at(-1)).toEqual([`${url}/projects/group%2Fwidget/export`, token]);
    }
    expect(runtime.getBitbucketMigrationSourceClient().apiUrl).toBe(
      "https://bb.example/rest/api/1.0",
    );
    expect(
      runtime.migrationConnectionError("bitbucket-server", "https://api.bitbucket.org/2.0"),
    ).toBeNull();
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT = "2000-01-01";
    expect(
      getCapabilityReport()
        .migrations.filter((r) => r.sourceProvider === "bitbucket-server")
        .map((r) => [r.sourceEdition, r.reasons[0]?.code]),
    ).toEqual([
      ["bitbucket-cloud", "source-auth-missing"],
      ["bitbucket-dc", "bitbucket-sftp-missing"],
    ]);
    delete process.env.GITLAB_SOURCE_TOKEN;
    expect(() => runtime.getGitLabMigrationSourceClient("https://gl.example/api/v4")).toThrow(
      "GITLAB_SOURCE_*",
    );
    expect(requests).toHaveLength(2);
  } finally {
    network.mockRestore();
  }
});
