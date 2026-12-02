import { reportedKey } from "$lib/server/migrate/source-identity";
import { mappingKey } from "$lib/source/mapping-key";
import { CloudInventoryClient } from "$lib/server/source/bitbucket/cloud-inventory";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCloudArchive } from "$lib/server/source/bitbucket/cloud-archive";

const repo = {
  full_name: "example/widget",
  is_private: true,
  description: "Synthetic repo",
  created_on: "2020-01-01T00:00:00Z",
  mainbranch: { name: "main" },
};
let dir = "";
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cloud-contract-"));
  const env = {
    BITBUCKET_SOURCE_EDITION: "cloud",
    BITBUCKET_SOURCE_WORKSPACE: "example",
    BITBUCKET_SOURCE_USERNAME: "fixture@example.invalid",
    BITBUCKET_SOURCE_TOKEN: "fixture",
    BITBUCKET_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
    ARCHIVE_DIR: dir,
  };
  saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(dir, { recursive: true, force: true });
});

test("combined archive preserves the Git ref, repository identity, PR metadata and author relationship", async () => {
  const accountId = "712020:aaaaaaaa-bbbb-cccc-dddd-111111111111";
  let sha = "";
  const archive = await buildCloudArchive("example", "widget", undefined, {
    runGit: async (program, args, options) => {
      expect(program).toBe("git");
      expect(args).toContain("--mirror");
      expect(args).toContain("http.followRedirects=false");
      const [url, bare] = args.slice(-2) as [string, string];
      expect(options.env.GIT_CONFIG_KEY_0).toBe("http." + url + ".extraHeader");
      expect(options.env.GIT_CONFIG_VALUE_0).toBe(
        "Authorization: Basic " + btoa("x-bitbucket-api-token-auth:fixture"),
      );
      expect(options.env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(options.env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(args.join(" ")).not.toContain("fixture:");
      expect(options.env).not.toHaveProperty("BITBUCKET_SOURCE_TOKEN");
      expect(options.env).not.toHaveProperty("GHEC_TARGET_TOKEN");
      expect(url).toBe("https://bitbucket.org/example/widget.git");
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          encoding: "utf8",
          env: {
            PATH: "/usr/bin:/bin",
            HOME: dir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "fixture@example.invalid",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "fixture@example.invalid",
          },
        });
      const local = join(dir, "local");
      git("init", "-q", "-b", "main", local);
      git("-C", local, "commit", "--allow-empty", "-qm", "fixture");
      git("-C", local, "tag", "v1");
      sha = git("-C", local, "rev-parse", "HEAD").trim();
      git("clone", "-q", "--mirror", local, bare);
    },
    fetch: async (url, options) => {
      expect(url.origin).toBe("https://api.bitbucket.org");
      expect(options.redirect).toBe("error");
      expect(new Headers(options.headers).get("authorization")).toBe(
        "Basic " + btoa("fixture@example.invalid:fixture"),
      );
      if (!url.pathname.endsWith("/pullrequests")) return Response.json(repo);
      if (url.searchParams.has("page")) return Response.json({ values: [] });
      expect(url.searchParams.getAll("state")).toContain("MERGED");
      const ref = {
        repository: { full_name: repo.full_name },
        branch: { name: "main" },
        commit: { hash: sha.slice(0, 12) },
      };
      return Response.json({
        next: url.origin + url.pathname + "?page=2",
        values: [
          {
            id: 3,
            title: "Land widget",
            description: "Body",
            state: "MERGED",
            author: { account_id: accountId, uuid: "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}", display_name: "Fixture" },
            created_on: repo.created_on,
            updated_on: repo.created_on,
            source: ref,
            destination: ref,
          },
        ],
      });
    },
  });
  const member = (path: string) =>
    execFileSync("tar", ["-xOzf", archive, "./" + path], { encoding: "utf8" });
  const [repository] = JSON.parse(member("repositories_000001.json"));
  const [pr] = JSON.parse(member("pull_requests_000001.json"));
  const [author] = JSON.parse(member("users_000001.json"));
  expect(reportedKey("ghe-migrator:bitbucket-server", "https://api.bitbucket.org/2.0", author.url))
    .toBe(mappingKey("https://api.bitbucket.org/2.0", accountId));
  expect(author.login).toBe("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
  expect(repository.git_url).toBe("tarball://root/repositories/example/widget.git");
  expect(pr).toMatchObject({
    title: "Land widget",
    body: "Body",
    repository: repository.url,
    user: author.url,
    head: { sha },
    base: { sha },
    merged_at: repo.created_on,
  });
  expect(member("repositories/example/widget.git/packed-refs")).toContain(sha + " refs/tags/v1");
  expect(member("repositories/example/widget.git/info/nwo").trim()).toBe(repo.full_name);
  expect((await stat(archive)).mode & 0o777).toBe(0o600);
});

test("refuses credentials outside the configured workspace and rejects a foreign continuation before fetching it", async () => {
  let calls = 0;
  const io = {
    runGit: async (_program: string, args: string[]) => {
      const bare = args.at(-1)!;
      execFileSync("git", ["init", "--bare", "-q", bare]);
    },
    fetch: async (url: URL) => {
      calls++;
      expect(url.hostname).toBe("api.bitbucket.org");
      return Response.json(
        calls === 1
          ? repo
          : {
              values: [],
              next: "https://example.invalid/2.0/repositories/example/widget/pullrequests",
            },
      );
    },
  };
  await expect(buildCloudArchive("neighbor", "widget", undefined, io)).rejects.toThrow("scope");
  await expect(buildCloudArchive("example", "../widget", undefined, io)).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(buildCloudArchive("example", "widget", undefined, io)).rejects.toThrow(
    "could not be built",
  );
  expect(calls).toBe(2);
  expect(await readdir(dir)).toEqual([]);
});

test("inventory publishes only complete repository identities from the admitted workspace", async () => {
  const item = {
    ...repo,
    name: "Widget",
    slug: "widget",
    workspace: { slug: "example" },
    uuid: "synthetic-id",
    updated_on: repo.created_on,
  };
  const client = new CloudInventoryClient();
  const result = await client.inventory("example", {}, async (req) => {
    expect(req.redirect).toBe("error");
    return req.url.endsWith("page=2")
      ? Response.json({ values: [item] })
      : Response.json({ values: [], next: req.url + "?page=2" });
  });
  expect(result.projectCount).toEqual({ kind: "exact", value: 1 });
  expect(result.projects[0]).toMatchObject({
    path: "example/widget",
    repositorySizeBytes: { kind: "unavailable" },
  });
  expect(client.getApiCalls()).toBe(2);
  await expect(
    client.inventory("example", {}, async () =>
      Response.json({ values: [{ ...item, full_name: "other/widget" }] }),
    ),
  ).rejects.toThrow();
});
