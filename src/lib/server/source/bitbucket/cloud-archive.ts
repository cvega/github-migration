import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import { BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import { BitbucketCloudDiscovery } from "./cloud-discovery";

const execute = promisify(execFile);
const repository = z.object({
  full_name: z.string(),
  is_private: z.boolean(),
  description: z.string(),
  created_on: z.iso.datetime({ offset: true }),
  mainbranch: z.object({ name: z.string() }),
});
const branch = z.object({
  repository: z.object({ full_name: z.string() }),
  branch: z.object({ name: z.string() }),
  commit: z.object({ hash: z.string().regex(/^[a-f0-9]{7,40}$/) }),
});
const author = z.object({
  uuid: z.string().regex(/^\{[a-f0-9-]{36}\}$/i),
  display_name: z.string(),
});
const pull = z.object({
  id: z.number().int().positive(),
  title: z.string(),
  description: z.string().nullable(),
  author,
  source: branch,
  destination: branch,
  state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
  created_on: z.string(),
  updated_on: z.string(),
  draft: z.boolean().optional(),
});
const page = z.object({ values: z.array(pull), next: z.url().optional() });
const safeEnv = {
  PATH: "/usr/bin:/bin",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "https",
  GIT_LFS_SKIP_SMUDGE: "1",
};

type GitCommand = (
  program: string,
  args: string[],
  options: { cwd: string; env: Record<string, string>; signal?: AbortSignal },
) => Promise<unknown>;
async function mirror(
  url: string,
  path: string,
  token: string,
  run: GitCommand,
  signal?: AbortSignal,
) {
  const authorization = Buffer.from(`x-bitbucket-api-token-auth:${token}`).toString("base64");
  await run(
    "git",
    [
      "-c",
      "http.followRedirects=false",
      "-c",
      "credential.helper=",
      "clone",
      "--mirror",
      "--template=",
      "--",
      url,
      path,
    ],
    {
      cwd: dirname(path),
      env: {
        ...safeEnv,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
      },
      signal,
    },
  );
}

export async function buildCloudArchive(
  workspace: string,
  slug: string,
  signal?: AbortSignal,
  io: { fetch(input: URL, init: RequestInit): Promise<Response>; runGit: GitCommand } = {
    fetch: globalThis.fetch,
    runGit: execute,
  },
) {
  const settings = config.sources.bitbucket;
  const connection = settings.cloudCredentials();
  const scoped = new BitbucketCloudDiscovery(connection);
  const check = () => {
    if (settings.edition() !== "cloud" || !BITBUCKET_CLOUD_REPO_SLUG.test(slug))
      throw new Error("Invalid Bitbucket Cloud repository");
    signal?.throwIfAborted();
    return scoped.headers(workspace);
  };
  check();
  const name = `${workspace}/${slug}`;
  const owner = `https://bitbucket.org/${workspace}`;
  const url = `${owner}/${slug}`;
  const api = `https://api.bitbucket.org/2.0/repositories/${name}`;
  let bytesLeft = 64 * 1024 ** 2;
  const get = async (link: string, path: string) => {
    const headers = check();
    const target = new URL(link);
    if (
      target.origin !== "https://api.bitbucket.org" ||
      target.pathname !== path ||
      target.username ||
      target.password ||
      target.hash
    )
      throw new Error("Invalid Bitbucket Cloud pagination link");

    const response = await io.fetch(target, {
      headers,
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
        : AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      await discardBody(response);
      throw new Error("Bitbucket Cloud request failed");
    }
    const text = await readBoundedBody(
      response,
      Math.min(8 * 1024 ** 2, bytesLeft),
      () => new Error("Bitbucket Cloud metadata limit exceeded"),
    );
    bytesLeft -= Buffer.byteLength(text);
    return JSON.parse(text) as unknown;
  };
  const dir = config.archive.directory();
  await mkdir(dir, { recursive: true });
  const temp = await mkdtemp(join(dir, "bitbucket-cloud-"));
  try {
    const repo = repository.parse(await get(api, new URL(api).pathname));
    if (repo.full_name !== name) throw new Error("Bitbucket Cloud repository changed");
    const root = join(temp, "archive");
    const relative = `repositories/${name}.git`;
    const bare = join(root, relative);
    await mkdir(join(root, "repositories", workspace), { recursive: true });
    check();
    await mirror(`${url}.git`, bare, connection.apiToken, io.runGit, signal);
    const manifest = (file: string, data: unknown) =>
      writeFile(join(root, file), JSON.stringify(data));
    await mkdir(join(bare, "info"), { recursive: true });
    await writeFile(join(bare, "info", "nwo"), `${name}\n`);
    await writeFile(join(bare, "info", "last-sync"), `${new Date().toISOString()}\n`);
    await manifest("schema.json", { version: "1.0.1" });
    await manifest("organizations_000001.json", [
      { type: "organization", url: owner, login: workspace, name: workspace, members: [] },
    ]);
    await manifest("repositories_000001.json", [
      {
        type: "repository",
        url,
        owner,
        name: slug,
        slug,
        description: repo.description,
        private: repo.is_private,
        created_at: repo.created_on,
        default_branch: repo.mainbranch.name,
        git_url: `tarball://root/${relative}`,
        wiki_url: null,
      },
    ]);
    const users = new Map<
      string,
      { type: string; url: string; login: string; name: string; emails: string[] }
    >();
    const ids = new Set<number>();
    const visited = new Set<string>();
    const path = `${new URL(api).pathname}/pullrequests`;
    let next: string | undefined =
      `${api}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED`;
    while (next) {
      if (visited.has(next) || visited.size >= 1000)
        throw new Error("Invalid Bitbucket Cloud pagination");
      visited.add(next);
      const result = page.parse(await get(next, path));
      const records = [];
      for (const pr of result.values) {
        if (
          ids.has(pr.id) ||
          pr.destination.repository.full_name !== name ||
          pr.source.repository.full_name !== name
        )
          throw new Error("Duplicate or cross-repository pull request");
        ids.add(pr.id);
        const login = pr.author.uuid.slice(1, -1);
        const user = `https://bitbucket.org/${login}`;
        users.set(login, {
          type: "user",
          url: user,
          login,
          name: pr.author.display_name,
          emails: [],
        });
        const ref = async (b: typeof pr.source) => {
          const { stdout } = await execute(
            "git",
            ["--git-dir", bare, "rev-parse", "--verify", `${b.commit.hash}^{commit}`],
            { env: safeEnv, signal },
          );
          return { ref: b.branch.name, sha: stdout.trim(), user: owner, repo: url };
        };
        records.push({
          type: "pull_request",
          url: `${url}/pull/${pr.id}`,
          repository: url,
          user,
          title: pr.title,
          body: pr.description ?? "",
          base: await ref(pr.destination),
          head: await ref(pr.source),
          created_at: pr.created_on,
          closed_at: pr.state === "OPEN" ? null : pr.updated_on,
          merged_at: pr.state === "MERGED" ? pr.updated_on : null,
          work_in_progress: pr.draft ?? false,
        });
      }
      await manifest(`pull_requests_${String(visited.size).padStart(6, "0")}.json`, records);
      next = result.next;
    }
    await manifest("users_000001.json", [...users.values()]);
    const archive = join(temp, "export.tar.gz");
    await execute("tar", ["-czf", archive, "-C", root, "."], { env: safeEnv, signal });
    const output = join(dir, `${Bun.randomUUIDv7()}.tar.gz`);
    await chmod(archive, 0o600);
    await rename(archive, output);
    return output;
  } catch {
    throw new Error("Bitbucket Cloud archive could not be built");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
