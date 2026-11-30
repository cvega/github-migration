import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { discardBody, readBoundedBody } from "$lib/server/core/http/body";
import { BITBUCKET_CLOUD_API_URL, BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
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

type CloudIo = { fetch(input: URL, init: RequestInit): Promise<Response>; runGit: GitCommand };

/** Names and locations of the one repository an archive holds. */
interface ArchivePaths {
  workspace: string;
  slug: string;
  name: string;
  owner: string;
  url: string;
  api: string;
  root: string;
  relative: string;
  bare: string;
}

type ArchiveUser = { type: string; url: string; login: string; name: string; emails: string[] };

/**
 * A JSON reader for one repository's API. Scope and abort are rechecked before each
 * request, a link off the expected path is refused, and all responses together are
 * capped at 64 MiB.
 */
function scopedJsonReader(check: () => Headers, io: Pick<CloudIo, "fetch">, signal?: AbortSignal) {
  let bytesLeft = 64 * 1024 ** 2;
  return async (link: string, path: string) => {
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
}
type JsonReader = ReturnType<typeof scopedJsonReader>;

function manifestWriter(root: string) {
  return (file: string, data: unknown) => writeFile(join(root, file), JSON.stringify(data));
}

/** Write the mirror's identity files and the schema, organization and repository manifests. */
async function writeRepositoryManifests(paths: ArchivePaths, repo: z.infer<typeof repository>) {
  const manifest = manifestWriter(paths.root);
  await mkdir(join(paths.bare, "info"), { recursive: true });
  await writeFile(join(paths.bare, "info", "nwo"), `${paths.name}\n`);
  await writeFile(join(paths.bare, "info", "last-sync"), `${new Date().toISOString()}\n`);
  await manifest("schema.json", { version: "1.0.1" });
  await manifest("organizations_000001.json", [
    {
      type: "organization",
      url: paths.owner,
      login: paths.workspace,
      name: paths.workspace,
      members: [],
    },
  ]);
  await manifest("repositories_000001.json", [
    {
      type: "repository",
      url: paths.url,
      owner: paths.owner,
      name: paths.slug,
      slug: paths.slug,
      description: repo.description,
      private: repo.is_private,
      created_at: repo.created_on,
      default_branch: repo.mainbranch.name,
      git_url: `tarball://root/${paths.relative}`,
      wiki_url: null,
    },
  ]);
}

/** Resolve a branch to the full commit SHA in the mirror; a missing commit refuses the archive. */
async function resolveRef(paths: ArchivePaths, b: z.infer<typeof branch>, signal?: AbortSignal) {
  const { stdout } = await execute(
    "git",
    ["--git-dir", paths.bare, "rev-parse", "--verify", `${b.commit.hash}^{commit}`],
    { env: safeEnv, signal },
  );
  return { ref: b.branch.name, sha: stdout.trim(), user: paths.owner, repo: paths.url };
}

function archiveAuthor(pr: z.infer<typeof pull>): ArchiveUser {
  const login = pr.author.uuid.slice(1, -1);
  return {
    type: "user",
    url: `https://bitbucket.org/${login}`,
    login,
    name: pr.author.display_name,
    emails: [],
  };
}

/** The archive record for one pull request, registering its author in `users`. */
async function pullRequestRecord(
  paths: ArchivePaths,
  pr: z.infer<typeof pull>,
  users: Map<string, ArchiveUser>,
  signal?: AbortSignal,
) {
  const author = archiveAuthor(pr);
  users.set(author.login, author);
  return {
    type: "pull_request",
    url: `${paths.url}/pull/${pr.id}`,
    repository: paths.url,
    user: author.url,
    title: pr.title,
    body: pr.description ?? "",
    base: await resolveRef(paths, pr.destination, signal),
    head: await resolveRef(paths, pr.source, signal),
    created_at: pr.created_on,
    closed_at: pr.state === "OPEN" ? null : pr.updated_on,
    merged_at: pr.state === "MERGED" ? pr.updated_on : null,
    work_in_progress: pr.draft ?? false,
  };
}

/** Both review and archive traverse all PR states with identical repository and page checks. */
async function* pullPages(get: JsonReader, api: string, name: string) {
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
    for (const pr of result.values) {
      if (
        ids.has(pr.id) ||
        pr.destination.repository.full_name !== name ||
        pr.source.repository.full_name !== name
      )
        throw new Error("Duplicate or cross-repository pull request");
      ids.add(pr.id);
    }
    yield result.values;
    next = result.next;
  }
}

async function writePullRequests(get: JsonReader, paths: ArchivePaths, signal?: AbortSignal) {
  const users = new Map<string, ArchiveUser>();
  const manifest = manifestWriter(paths.root);
  let pageNumber = 0;
  for await (const pulls of pullPages(get, paths.api, paths.name)) {
    const records = [];
    for (const pr of pulls) records.push(await pullRequestRecord(paths, pr, users, signal));
    await manifest(`pull_requests_${String(++pageNumber).padStart(6, "0")}.json`, records);
  }
  return [...users.values()];
}

/** Pack the archive root and move it into the archive directory, readable only by its owner. */
async function packArchive(temp: string, root: string, dir: string, signal?: AbortSignal) {
  const archive = join(temp, "export.tar.gz");
  await execute("tar", ["-czf", archive, "-C", root, "."], { env: safeEnv, signal });
  const output = join(dir, `${Bun.randomUUIDv7()}.tar.gz`);
  await chmod(archive, 0o600);
  await rename(archive, output);
  return output;
}

function cloudRepository(
  workspace: string,
  slug: string,
  io: Pick<CloudIo, "fetch">,
  signal?: AbortSignal,
) {
  const settings = config.sources.bitbucket;
  const connection = settings.cloudCredentials();
  const scoped = new BitbucketCloudDiscovery(connection);
  // Checked before every request and the clone, so an edition change, abort or expired
  // token stops the export instead of sending credentials outside the workspace.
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
  const api = `${BITBUCKET_CLOUD_API_URL}/repositories/${name}`;
  const get = scopedJsonReader(check, io, signal);
  return { connection, check, name, owner, url, api, get };
}

async function readRepository(get: JsonReader, api: string, name: string) {
  const repo = repository.parse(await get(api, new URL(api).pathname));
  if (repo.full_name !== name) throw new Error("Bitbucket Cloud repository changed");
  return repo;
}

/** The Cloud archive writes one user per PR author and no teams. */
export async function collectCloudArchiveUserUrls(
  workspace: string,
  slug: string,
  signal?: AbortSignal,
) {
  const { get, api, name } = cloudRepository(workspace, slug, { fetch: globalThis.fetch }, signal);
  await readRepository(get, api, name);
  const users = new Set<string>();
  for await (const pulls of pullPages(get, api, name)) {
    for (const pr of pulls) users.add(archiveAuthor(pr).url);
  }
  return users;
}

export async function buildCloudArchive(
  workspace: string,
  slug: string,
  signal?: AbortSignal,
  io: CloudIo = {
    fetch: globalThis.fetch,
    runGit: execute,
  },
) {
  const { connection, check, name, owner, url, api, get } = cloudRepository(
    workspace,
    slug,
    io,
    signal,
  );
  const dir = config.archive.directory();
  await mkdir(dir, { recursive: true });
  const temp = await mkdtemp(join(dir, "bitbucket-cloud-"));
  try {
    const repo = await readRepository(get, api, name);
    const root = join(temp, "archive");
    const relative = `repositories/${name}.git`;
    const bare = join(root, relative);
    const paths = { workspace, slug, name, owner, url, api, root, relative, bare };
    await mkdir(join(root, "repositories", workspace), { recursive: true });
    check();
    await mirror(`${url}.git`, bare, connection.apiToken, io.runGit, signal);
    await writeRepositoryManifests(paths, repo);
    const users = await writePullRequests(get, paths, signal);
    await manifestWriter(root)("users_000001.json", users);
    return await packArchive(temp, root, dir, signal);
  } catch {
    // Any failure after the temporary directory exists is reported without provider detail.
    throw new Error("Bitbucket Cloud archive could not be built");
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
