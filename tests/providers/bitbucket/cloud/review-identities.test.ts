import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";

const selection = {
  sourceApiUrl: BITBUCKET_CLOUD_API_URL,
  sourceOrg: "example",
  sourceRepos: ["one", "two"],
};
const collect = getServerSourceProviderAdapter("bitbucket-server").collectReviewIdentities;
const env = {
  BITBUCKET_SOURCE_EDITION: "cloud",
  BITBUCKET_CLOUD_WORKSPACE: "example",
  BITBUCKET_CLOUD_EMAIL: "fixture@example.invalid",
  BITBUCKET_CLOUD_API_TOKEN: "fixture",
  BITBUCKET_CLOUD_TOKEN_EXPIRES_AT: "2099-01-01",
};
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const repo = (slug: string) => ({
  full_name: `example/${slug}`,
  is_private: true,
  description: "",
  created_on: "2020-01-01T00:00:00Z",
  mainbranch: { name: "trunk" },
});
const uuid = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
function pull(slug: string, id: number, login: string) {
  const branch = { repository: repo(slug), branch: { name: "trunk" }, commit: { hash: "abcdef0" } };
  return {
    id,
    source: branch,
    destination: branch,
    state: "SUPERSEDED",
    title: "",
    description: null,
    author: { uuid: `{${login}}`, display_name: "Duplicate display" },
    created_on: "",
    updated_on: "",
  };
}

test("unions every selected repository's archive authors by exact key across pages", async () => {
  const api = `${BITBUCKET_CLOUD_API_URL}/repositories/example`;
  using network = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(repo("one")))
    .mockResolvedValueOnce(
      Response.json({ values: [pull("one", 1, uuid)], next: `${api}/one/pullrequests?page=2` }),
    )
    .mockResolvedValueOnce(Response.json({ values: [pull("one", 2, uuid.toLowerCase())] }))
    .mockResolvedValueOnce(Response.json(repo("two")))
    .mockResolvedValueOnce(Response.json({ values: [pull("two", 1, uuid)] }));
  expect(await collect(selection)).toEqual({
    status: "complete",
    identities: [uuid, uuid.toLowerCase()].map((id) => ({
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceIdentity: `https://bitbucket.org/${id}`,
    })),
  });
  expect(network.mock.calls.map(([url]) => String(url))).toEqual([
    `${api}/one`,
    `${api}/one/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`,
    `${api}/one/pullrequests?page=2`,
    `${api}/two`,
    `${api}/two/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`,
  ]);
});

test("a checked empty archive returns a complete empty list", async () => {
  using network = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(repo("one")))
    .mockResolvedValueOnce(Response.json({ values: [] }));
  expect(await collect({ ...selection, sourceRepos: ["one"] })).toEqual({
    status: "complete",
    identities: [],
  });
  expect(network).toHaveBeenCalledTimes(2);
});

test("an incomplete second repository discards all candidates and refuses a crossed continuation", async () => {
  using network = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(repo("one")))
    .mockResolvedValueOnce(Response.json({ values: [pull("one", 1, uuid)] }))
    .mockResolvedValueOnce(Response.json(repo("two")))
    .mockResolvedValueOnce(
      Response.json({
        values: [],
        next: `${BITBUCKET_CLOUD_API_URL}/repositories/other/three/pullrequests`,
      }),
    );
  expect(await collect(selection)).toEqual({ status: "unavailable" });
  expect(network).toHaveBeenCalledTimes(4);
});

test("unavailable editions, absent selections and changed scope perform no credentialed reads", async () => {
  using network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  expect(await getServerSourceProviderAdapter("gitlab").collectReviewIdentities(selection)).toEqual(
    { status: "unavailable" },
  );
  for (const change of [
    { sourceRepos: [] },
    { sourceApiUrl: "https://dc.invalid" },
    { sourceOrg: "other" },
    { sourceRepos: ["../other"] },
  ]) {
    expect(await collect({ ...selection, ...change })).toEqual({ status: "unavailable" });
  }
  process.env.BITBUCKET_SOURCE_EDITION = "data-center";
  expect(await collect(selection)).toEqual({ status: "unavailable" });
  expect(network).not.toHaveBeenCalled();
});
