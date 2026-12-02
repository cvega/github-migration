import {mappingKey} from "$lib/source/mapping-key";
/**
 * Characterizes the Bitbucket Cloud repository inventory: the projection of each
 * listed repository, progress per page, and every refusal of a listing that is
 * not exactly the admitted workspace.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { withIdentityCounts } from "$lib/server/profile/collection/identity-counts";
import { CloudInventoryClient } from "$lib/server/source/bitbucket/cloud-inventory";
import type { SourceInventoryProgress } from "$lib/source/types";

const LIST = "https://api.bitbucket.org/2.0/repositories/example";
const unavailable = { kind: "unavailable", reason: "not-reported" } as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  const env = {
    BITBUCKET_SOURCE_EDITION: "cloud",
    BITBUCKET_SOURCE_WORKSPACE: "example",
    BITBUCKET_SOURCE_USERNAME: "fixture@example.invalid",
    BITBUCKET_SOURCE_TOKEN: "fixture",
    BITBUCKET_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
  };
  saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function item(slug: string, fields: Record<string, unknown> = {}) {
  return {
    uuid: `{${slug}}`,
    slug,
    name: slug.toUpperCase(),
    full_name: `example/${slug}`,
    workspace: { slug: "example" },
    is_private: true,
    mainbranch: { name: "main" },
    updated_on: "2026-01-01T00:00:00Z",
    ...fields,
  };
}

type Page = { values: unknown[]; next?: string };
function transport(pages: Page[]) {
  const seen: Request[] = [];
  return {
    seen,
    send: async (request: Request) => {
      seen.push(request);
      const page = pages.shift();
      if (!page) throw new Error("unexpected page request");
      return Response.json(page);
    },
  };
}

describe("Bitbucket Cloud inventory", () => {
  test("projects each repository and reports progress after every page", async () => {
    const { send, seen } = transport([
      {
        values: [
          item("alpha", { size: 2048 }),
          item("beta", { is_private: false, mainbranch: null }),
        ],
        next: `${LIST}?page=2`,
      },
      { values: [item("gamma", { updated_on: null })] },
    ]);
    const progress: SourceInventoryProgress[] = [];
    const client = new CloudInventoryClient();

    const result = await client.inventory("example", { onProgress: (p) => progress.push(p) }, send);

    expect(seen.map((request) => request.url)).toEqual([LIST, `${LIST}?page=2`]);
    expect(progress).toEqual([
      { provider: "bitbucket-server", namespace: "example", discovered: 2, page: 1 },
      { provider: "bitbucket-server", namespace: "example", discovered: 3, page: 2 },
    ]);
    expect(result).toMatchObject({
      version: 1,
      provider: "bitbucket-server",
      sourceApiUrl: "https://api.bitbucket.org/2.0",
      namespace: "example",
      projectCount: { kind: "exact", value: 3 },
    });
    expect(result.projects[0]).toEqual({
      provider: "bitbucket-server",
      path: "example/alpha",
      sourceId: "{alpha}",
      name: "ALPHA",
      visibility: "private",
      archived: false,
      defaultBranch: "main",
      lastActivityAt: "2026-01-01T00:00:00Z",
      repositorySizeBytes: { kind: "exact", value: 2048 },
      storageSizeBytes: unavailable,
      lfsObjectsSizeBytes: unavailable,
      packagesSizeBytes: unavailable,
      wikiSizeBytes: unavailable,
      uploadsSizeBytes: unavailable,
      jobArtifactsSizeBytes: unavailable,
      pipelineArtifactsSizeBytes: unavailable,
      snippetsSizeBytes: unavailable,
      containerRegistrySizeBytes: unavailable,
    });
    expect(result.projects[1]).toMatchObject({
      visibility: "public",
      defaultBranch: null,
      repositorySizeBytes: unavailable,
    });
    expect(result.projects[2]).toMatchObject({ lastActivityAt: null });
    expect(client.getApiCalls()).toBe(2);
  });

  test("profiles Cloud authors, participants and workspace members with archive keys and private account metadata", async () => {
    const client = new CloudInventoryClient();
    const listed = transport([{ values: [item("service")] }]);
    const inventory = await client.inventory("example", {}, listed.send);
    const user = (id: number) => ({
      uuid: `{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa${id}}`,
      account_id: `account:${id}`,
      display_name: `Person ${id}`,
      nickname: `nick${id}`,
      username: "ignored",
      email: "ignored@example.test",
    });
    const requests: string[] = [];
    const records = await client.identities(inventory, {}, async (request) => {
      requests.push(request.url);
      expect(request.redirect).toBe("error");
      const url = new URL(request.url);
      if (url.pathname.endsWith("/members")) return Response.json({ values: [{ user: user(1) }] });
      return Response.json({
        values: [{ author: user(1), participants: [{ user: user(2) }] }],
        next: "https://elsewhere.example/2.0/repositories/example/service/pullrequests",
      });
    });
    expect(requests).toHaveLength(2);
    expect(client.getApiCalls()).toBe(3);
    expect(new URL(requests[1] ?? "").searchParams.get("sort")).toBe("-created_on");
    expect(records.get("{service}")).toEqual({
      people: {
        kind: "at-least",
        records: [1, 2].map((id) => ({
          sourceIdentity: mappingKey("https://api.bitbucket.org/2.0",`aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa${id}`),
          accountId: `account:${id}`,
          displayName: `Person ${id}`,
          nickname: `nick${id}`,
        })),
      },
      teams: { kind: "unavailable", reason: "unsupported" },
    });
  });

  test.each([true, false])("bounds all workspace identity pages (has member: %s)", async (hasMember) => {
    const client = new CloudInventoryClient();
    const repos = Array.from({ length: 60 }, (_, i) => item(`r${i}`));
    const inventory = await client.inventory("example", {}, transport([{ values: repos }]).send);
    const member = { uuid: "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1}", display_name: "Member" };
    const author = { uuid: "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2}", display_name: "Author" };
    const seen: URL[] = [];
    const records = await client.identities(inventory, {}, async (request) => {
      const url = new URL(request.url);
      seen.push(url);
      if (url.pathname.endsWith("/members")) {
        return Response.json(url.searchParams.has("page")
          ? { values: hasMember ? [{ user: member }] : [] }
          : { values: [], next: `${url}&page=2` });
      }
      return Response.json({
        values: [{ author, participants: [] }],
        next: url.pathname.includes("/r47/") && !url.searchParams.has("page") ? `${url}&page=2` : undefined,
      });
    });
    expect(withIdentityCounts(inventory, records).identityCounts?.all.people).toEqual({
      kind: "at-least",
      value: hasMember ? 2 : 1,
    });
    expect(seen).toHaveLength(50);
    expect(seen.at(-1)?.pathname).toBe("/2.0/repositories/example/r47/pullrequests");
    expect(records.get("{r46}")?.people.kind).toBe("exact");
    expect(records.get("{r47}")?.people).toMatchObject({
      kind: "at-least",
      records: (hasMember ? [member, author] : [author]).map(u => ({ displayName: u.display_name })),
    });
    for (const repo of repos.slice(48)) {
      expect(records.get(repo.uuid)?.people).toMatchObject(hasMember
        ? { kind: "at-least", records: [{ displayName: "Member" }] }
        : { kind: "unavailable", reason: "request-budget" });
    }
  });

  test("passes the caller's abort signal with the request timeout", async () => {
    const controller = new AbortController();
    let signal: AbortSignal | null | undefined;
    const client = new CloudInventoryClient();
    await client.inventory("example", { signal: controller.signal }, async (_request, init) => {
      signal = init.signal;
      return Response.json({ values: [] });
    });
    expect(signal?.aborted).toBe(false);
    controller.abort();
    expect(signal?.aborted).toBe(true);
  });

  test.each([
    ["another workspace", item("alpha", { workspace: { slug: "other" } })],
    ["a full name outside the workspace", item("alpha", { full_name: "other/alpha" })],
    ["a full name that is not the slug", item("alpha", { full_name: "example/beta" })],
  ])("refuses %s", async (_name, entry) => {
    const { send } = transport([{ values: [entry] }]);
    await expect(new CloudInventoryClient().inventory("example", {}, send)).rejects.toThrow(
      "Invalid Bitbucket Cloud repository inventory",
    );
  });

  test("refuses a repeated path or ID, even across pages", async () => {
    const repeatedPath = transport([
      { values: [item("alpha")], next: `${LIST}?page=2` },
      { values: [item("alpha", { uuid: "{other}" })] },
    ]);
    await expect(
      new CloudInventoryClient().inventory("example", {}, repeatedPath.send),
    ).rejects.toThrow("Invalid Bitbucket Cloud repository inventory");
    const repeatedId = transport([{ values: [item("alpha"), item("beta", { uuid: "{alpha}" })] }]);
    await expect(
      new CloudInventoryClient().inventory("example", {}, repeatedId.send),
    ).rejects.toThrow("Invalid Bitbucket Cloud repository inventory");
  });

  test("refuses more than 10,000 repositories", async () => {
    const values = Array.from({ length: 10_001 }, (_, i) => item(`r${i}`));
    const { send } = transport([{ values }]);
    await expect(new CloudInventoryClient().inventory("example", {}, send)).rejects.toThrow(
      "Invalid Bitbucket Cloud repository inventory",
    );
  });

  test("refuses a failed or malformed page", async () => {
    const client = new CloudInventoryClient();
    await expect(
      client.inventory("example", {}, async () => new Response("down", { status: 502 })),
    ).rejects.toThrow("Bitbucket Cloud repository list failed");
    await expect(
      client.inventory("example", {}, async () => Response.json({ values: [{ slug: "x" }] })),
    ).rejects.toThrow();
    expect(client.getApiCalls()).toBe(2);
  });

  test("refuses a continuation outside the workspace before requesting it", async () => {
    const { send, seen } = transport([
      { values: [], next: "https://api.bitbucket.org/2.0/repositories/other" },
    ]);
    await expect(new CloudInventoryClient().inventory("example", {}, send)).rejects.toThrow(
      "Invalid Bitbucket Cloud pagination link",
    );
    expect(seen).toHaveLength(1);
  });

  test("requires the Cloud edition", async () => {
    process.env.BITBUCKET_SOURCE_EDITION = "data-center";
    const { send, seen } = transport([]);
    await expect(new CloudInventoryClient().inventory("example", {}, send)).rejects.toThrow(
      "Bitbucket Cloud is not active",
    );
    expect(seen).toEqual([]);
  });
});
