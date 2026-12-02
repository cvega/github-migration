/**
 * Characterizes every manifest the Bitbucket Cloud archive writes and each
 * refusal that discards a partial archive.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { buildCloudArchive } from "$lib/server/source/bitbucket/cloud-archive";

const API = "https://api.bitbucket.org/2.0/repositories/example/widget";
const repo = {
  full_name: "example/widget",
  is_private: false,
  description: "Synthetic repo",
  created_on: "2020-01-01T00:00:00Z",
  mainbranch: { name: "trunk" },
};
const AUTHOR = "{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}";
const OTHER = "{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}";
let dir = "";
let saved: Record<string, string | undefined>;
let shas: { trunk: string; feature: string } = { trunk: "", feature: "" };

const gitEnv = () => ({
  PATH: "/usr/bin:/bin",
  HOME: dir,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
});
const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", env: gitEnv() });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cloud-manifest-"));
  const env = {
    BITBUCKET_SOURCE_EDITION: "cloud",
    BITBUCKET_SOURCE_WORKSPACE: "example",
    BITBUCKET_SOURCE_USERNAME: "fixture@example.invalid",
    BITBUCKET_SOURCE_TOKEN: "fixture",
    BITBUCKET_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
    ARCHIVE_DIR: join(dir, "archives"),
  };
  saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const local = join(dir, "local");
  git("init", "-q", "-b", "trunk", local);
  git("-C", local, "commit", "--allow-empty", "-qm", "base");
  shas.trunk = git("-C", local, "rev-parse", "HEAD").trim();
  git("-C", local, "checkout", "-qb", "feature");
  git("-C", local, "commit", "--allow-empty", "-qm", "feature");
  shas.feature = git("-C", local, "rev-parse", "HEAD").trim();
});

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(dir, { recursive: true, force: true });
});

const runGit = async (_program: string, args: string[]) => {
  git("clone", "-q", "--mirror", join(dir, "local"), args.at(-1)!);
};

const ref = (branch: "trunk" | "feature", fullName = repo.full_name) => ({
  repository: { full_name: fullName },
  branch: { name: branch },
  commit: { hash: shas[branch].slice(0, 12) },
});

function pull(id: number, fields: Record<string, unknown> = {}) {
  return {
    id,
    title: `PR ${id}`,
    description: `Body ${id}`,
    state: "OPEN",
    author: { uuid: AUTHOR, display_name: "Fixture" },
    created_on: "2020-02-01T00:00:00Z",
    updated_on: "2020-03-01T00:00:00Z",
    source: ref("feature"),
    destination: ref("trunk"),
    ...fields,
  };
}

/** Serve the repository, then each pull-request page in order. */
function serve(pages: Array<{ values: unknown[]; next?: string }>, repository: unknown = repo) {
  const seen: string[] = [];
  return {
    seen,
    io: {
      runGit,
      fetch: async (url: URL) => {
        seen.push(url.toString());
        if (!url.pathname.endsWith("/pullrequests")) return Response.json(repository);
        const page = pages.shift();
        if (!page) throw new Error("unexpected page request");
        return Response.json(page);
      },
    },
  };
}

const member = (archive: string, path: string) =>
  JSON.parse(execFileSync("tar", ["-xOzf", archive, `./${path}`], { encoding: "utf8" }));
const archives = async () => readdir(join(dir, "archives"));

describe("Bitbucket Cloud archive manifests", () => {
  test("writes the organization, repository, users and one pull-request file per page", async () => {
    const second = `${API}/pullrequests?page=2`;
    const { io, seen } = serve([
      {
        next: second,
        values: [
          pull(1),
          pull(2, { state: "MERGED", description: null, draft: true }),
          pull(3, { state: "DECLINED", author: { uuid: OTHER, display_name: "Other" } }),
        ],
      },
      {
        values: [
          pull(4, { state: "SUPERSEDED", author: { uuid: AUTHOR, display_name: "Renamed" } }),
        ],
      },
    ]);

    const archive = await buildCloudArchive("example", "widget", undefined, io);

    expect(seen).toEqual([
      API,
      `${API}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&fields=%2Bvalues.author.account_id`,
      second,
    ]);
    expect(member(archive, "schema.json")).toEqual({ version: "1.0.1" });
    expect(member(archive, "organizations_000001.json")).toEqual([
      {
        type: "organization",
        url: "https://bitbucket.org/example",
        login: "example",
        name: "example",
        members: [],
      },
    ]);
    expect(member(archive, "repositories_000001.json")).toEqual([
      {
        type: "repository",
        url: "https://bitbucket.org/example/widget",
        owner: "https://bitbucket.org/example",
        name: "widget",
        slug: "widget",
        description: "Synthetic repo",
        private: false,
        created_at: "2020-01-01T00:00:00Z",
        default_branch: "trunk",
        git_url: "tarball://root/repositories/example/widget.git",
        wiki_url: null,
      },
    ]);
    const url = "https://bitbucket.org/example/widget";
    const base = {
      ref: "trunk",
      sha: shas.trunk,
      user: "https://bitbucket.org/example",
      repo: url,
    };
    const head = { ...base, ref: "feature", sha: shas.feature };
    const first = member(archive, "pull_requests_000001.json");
    expect(first).toEqual([
      {
        type: "pull_request",
        url: `${url}/pull/1`,
        repository: url,
        user: `https://bitbucket.org/${AUTHOR.slice(1, -1)}`,
        title: "PR 1",
        body: "Body 1",
        base,
        head,
        created_at: "2020-02-01T00:00:00Z",
        closed_at: null,
        merged_at: null,
        work_in_progress: false,
      },
      expect.objectContaining({
        body: "",
        closed_at: "2020-03-01T00:00:00Z",
        merged_at: "2020-03-01T00:00:00Z",
        work_in_progress: true,
      }),
      expect.objectContaining({
        user: `https://bitbucket.org/${OTHER.slice(1, -1)}`,
        closed_at: "2020-03-01T00:00:00Z",
        merged_at: null,
      }),
    ]);
    expect(member(archive, "pull_requests_000002.json")).toEqual([
      expect.objectContaining({ url: `${url}/pull/4`, closed_at: "2020-03-01T00:00:00Z" }),
    ]);
    // One user per author; the latest display name wins.
    expect(member(archive, "users_000001.json")).toEqual([
      {
        type: "user",
        url: `https://bitbucket.org/${AUTHOR.slice(1, -1)}`,
        login: AUTHOR.slice(1, -1),
        name: "Renamed",
        emails: [],
      },
      {
        type: "user",
        url: `https://bitbucket.org/${OTHER.slice(1, -1)}`,
        login: OTHER.slice(1, -1),
        name: "Other",
        emails: [],
      },
    ]);
    expect(await archives()).toEqual([basename(archive)]);
  });

  test("writes an empty pull-request file for a repository without pull requests", async () => {
    const { io } = serve([{ values: [] }]);
    const archive = await buildCloudArchive("example", "widget", undefined, io);
    expect(member(archive, "pull_requests_000001.json")).toEqual([]);
    expect(member(archive, "users_000001.json")).toEqual([]);
  });
});

describe("Bitbucket Cloud archive refusals", () => {
  const refusals: Array<[string, () => ReturnType<typeof serve>]> = [
    ["a renamed repository", () => serve([], { ...repo, full_name: "example/other" })],
    ["a malformed repository", () => serve([], { ...repo, mainbranch: null })],
    [
      "a repeated page link",
      () =>
        serve([
          {
            values: [],
            next: `${API}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED&fields=%2Bvalues.author.account_id`,
          },
        ]),
    ],
    ["a page link on another path", () => serve([{ values: [], next: `${API}/issues?page=2` }])],
    [
      "a page link with credentials",
      () =>
        serve([
          {
            values: [],
            next: `https://u:p@api.bitbucket.org/2.0/repositories/example/widget/pullrequests?page=2`,
          },
        ]),
    ],
    [
      "a page link with a fragment",
      () => serve([{ values: [], next: `${API}/pullrequests?page=2#x` }]),
    ],
    ["a duplicate pull request", () => serve([{ values: [pull(1), pull(1)] }])],
    [
      "a pull request from a fork",
      () => serve([{ values: [pull(1, { source: ref("feature", "fork/widget") })] }]),
    ],
    [
      "a pull request into another repository",
      () => serve([{ values: [pull(1, { destination: ref("trunk", "example/other") })] }]),
    ],
    [
      "a commit missing from the mirror",
      () =>
        serve([
          {
            values: [pull(1, { source: { ...ref("feature"), commit: { hash: "0123456789ab" } } })],
          },
        ]),
    ],
  ];

  test.each(refusals)("discards the archive for %s", async (_name, setup) => {
    const { io } = setup();
    await expect(buildCloudArchive("example", "widget", undefined, io)).rejects.toThrow(
      "Bitbucket Cloud archive could not be built",
    );
    expect(await archives()).toEqual([]);
  });

  test("discards the archive when a request fails", async () => {
    const io = { runGit, fetch: async () => new Response("down", { status: 503 }) };
    await expect(buildCloudArchive("example", "widget", undefined, io)).rejects.toThrow(
      "Bitbucket Cloud archive could not be built",
    );
    expect(await archives()).toEqual([]);
  });

  test("refuses another edition or an aborted signal before any request", async () => {
    let calls = 0;
    const io = {
      runGit,
      fetch: async () => {
        calls++;
        return Response.json(repo);
      },
    };
    const aborted = AbortSignal.abort(new Error("stopped"));
    await expect(buildCloudArchive("example", "widget", aborted, io)).rejects.toThrow("stopped");
    process.env.BITBUCKET_SOURCE_EDITION = "data-center";
    await expect(buildCloudArchive("example", "widget", undefined, io)).rejects.toThrow(
      "Invalid Bitbucket Cloud repository",
    );
    expect(calls).toBe(0);
  });
});
