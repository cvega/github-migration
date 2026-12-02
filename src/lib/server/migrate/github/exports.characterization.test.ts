import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Migration } from "$lib/migrate/types";
import type { GitHubClients } from "$lib/server/core/github";
import { __setArchiveTransportDependenciesForTests, resolveMigrationArchives } from "./exports";

// Characterization of resolveMigrationArchives and its archive download: the
// step order, the export-pending markers, redirect and credential handling and
// temporary-file cleanup. A loopback fixture server stands in for GHES; no
// request leaves the machine.

type Route = (request: Request) => Response;
let routes: Record<string, Route> = {};
const seen: Array<{ path: string; authorization: string | null }> = [];
let server: ReturnType<typeof Bun.serve>;
let foreign: ReturnType<typeof Bun.serve>;
let foreignRequests = 0;
let archiveDirectory = "";
const previousArchiveDirectory = process.env.ARCHIVE_DIR;
let restore = () => {};

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      seen.push({ path, authorization: request.headers.get("authorization") });
      return routes[path]?.(request) ?? new Response("missing", { status: 404 });
    },
  });
  foreign = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      foreignRequests += 1;
      return new Response("foreign");
    },
  });
});
afterAll(() => {
  server.stop(true);
  foreign.stop(true);
});
beforeEach(() => {
  routes = {};
  seen.length = 0;
  foreignRequests = 0;
  archiveDirectory = mkdtempSync(join(tmpdir(), "archive-characterization-"));
  process.env.ARCHIVE_DIR = archiveDirectory;
});
afterEach(() => {
  restore();
  rmSync(archiveDirectory, { recursive: true, force: true });
  if (previousArchiveDirectory === undefined) delete process.env.ARCHIVE_DIR;
  else process.env.ARCHIVE_DIR = previousArchiveDirectory;
});

const origin = () => `http://127.0.0.1:${server.port}`;
const clients = {
  source: {},
  targetGraphql: {},
  getSourceToken: async () => "inert-source-token",
  getTargetToken: async () => "inert-target-token",
} as unknown as GitHubClients;

function migration(): Migration {
  return {
    id: "archives",
    sourceApiUrl: `${origin()}/api/v3`,
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "cloud",
    targetApiUrl: "https://api.acme.ghe.com",
  } as Migration;
}

function transport(urls: { git: string; metadata: string }) {
  const operations: string[] = [];
  const uploads: Array<{ name: string; body: string; organizationId: string; token: string }> = [];
  restore = __setArchiveTransportDependenciesForTests({
    startGitArchiveExport: async () => {
      operations.push("start-git");
      return 11;
    },
    startMetadataArchiveExport: async (_client, _org, _repo, skipReleases, lockSource) => {
      operations.push(`start-metadata:${skipReleases}:${lockSource}`);
      return 12;
    },
    waitForArchive: async (_client, org, archiveId) => {
      operations.push(`wait:${org}:${archiveId}`);
      return archiveId === 11 ? urls.git : urls.metadata;
    },
    getOrgDatabaseId: async (_graphql, org) => {
      operations.push(`org:${org}`);
      return "4242";
    },
    uploadArchive: async (file, name, organizationId, token, uploadsUrl) => {
      expect(uploadsUrl).toBe("https://uploads.acme.ghe.com");
      uploads.push({
        name,
        body: new TextDecoder().decode(file instanceof Blob ? await file.arrayBuffer() : file),
        organizationId,
        token,
      });
      operations.push(`upload:${name}`);
      return `gei://${name}`;
    },
  });
  return { operations, uploads };
}

function resolve(options: { directPassthrough?: boolean; noSslVerify?: boolean } = {}) {
  const steps: string[] = [];
  const pending: boolean[] = [];
  const result = resolveMigrationArchives(
    clients,
    migration(),
    { skipReleases: true, lockSource: false, ...options },
    (message) => steps.push(message),
    (value) => pending.push(value),
  );
  return { result, steps, pending };
}

test("downloads both archives with the source token, uploads them, then removes the files", async () => {
  routes["/git"] = () => new Response(null, { status: 302, headers: { location: "/git-final" } });
  routes["/git-final"] = () => new Response("git-bytes");
  routes["/metadata"] = () => new Response("metadata-bytes");
  const { operations, uploads } = transport({
    git: `${origin()}/git`,
    metadata: `${origin()}/metadata`,
  });
  const { result, steps, pending } = resolve();
  await expect(result).resolves.toEqual({
    gitArchiveUrl: "gei://git-archive.tar.gz",
    metadataArchiveUrl: "gei://metadata-archive.tar.gz",
  });
  expect(steps).toEqual([
    "Exporting archives from source",
    "Waiting for archive exports to complete",
    "Downloading archives from source",
    "Uploading archives to GitHub storage",
    "Archives uploaded",
  ]);
  expect(pending).toEqual([true, false]);
  expect(operations).toEqual([
    "start-git",
    "start-metadata:true:false",
    "wait:acme:11",
    "wait:acme:12",
    "org:cloud",
    "upload:git-archive.tar.gz",
    "upload:metadata-archive.tar.gz",
  ]);
  expect(uploads).toEqual([
    {
      name: "git-archive.tar.gz",
      body: "git-bytes",
      organizationId: "4242",
      token: "inert-target-token",
    },
    {
      name: "metadata-archive.tar.gz",
      body: "metadata-bytes",
      organizationId: "4242",
      token: "inert-target-token",
    },
  ]);
  expect(seen.map(({ path }) => path).sort()).toEqual(["/git", "/git-final", "/metadata"]);
  expect(new Set(seen.map(({ authorization }) => authorization))).toEqual(
    new Set(["Bearer inert-source-token"]),
  );
  expect(readdirSync(archiveDirectory)).toEqual([]);
});

test("direct passthrough waits for each archive in order and downloads nothing", async () => {
  const { operations } = transport({ git: `${origin()}/git`, metadata: `${origin()}/metadata` });
  const { result, steps, pending } = resolve({ directPassthrough: true });
  await expect(result).resolves.toEqual({
    gitArchiveUrl: `${origin()}/git`,
    metadataArchiveUrl: `${origin()}/metadata`,
  });
  expect(steps).toEqual(["Exporting archives from source (direct transfer)"]);
  expect(pending).toEqual([true, false]);
  expect(operations).toEqual([
    "start-git",
    "start-metadata:true:false",
    "wait:acme:11",
    "wait:acme:12",
  ]);
  expect(seen).toEqual([]);
});

test.each([
  {
    name: "a redirect to another origin",
    route: (): Response =>
      new Response(null, {
        status: 307,
        headers: { location: `http://127.0.0.1:${foreign.port}/x` },
      }),
    error: "Refusing to send credentials to",
    requests: 1,
  },
  {
    name: "a redirect without a location",
    route: (): Response => new Response(null, { status: 301 }),
    error: "Archive redirect did not include a location",
    requests: 1,
  },
  {
    name: "a redirect loop",
    route: (): Response => new Response(null, { status: 308, headers: { location: "/git" } }),
    error: "Archive download exceeded the redirect limit",
    requests: 6,
  },
  {
    name: "an unsuccessful status",
    route: (): Response => new Response("inert upstream diagnostic", { status: 500 }),
    error: "Download failed: 500",
    requests: 1,
  },
])(
  "rejects $name without uploading or leaving files behind",
  async ({ route, error, requests }) => {
    routes["/git"] = route;
    routes["/metadata"] = () => new Response("metadata-bytes");
    const { uploads } = transport({ git: `${origin()}/git`, metadata: `${origin()}/metadata` });
    const { result } = resolve();
    await expect(result).rejects.toThrow(error);
    expect(seen.filter(({ path }) => path === "/git")).toHaveLength(requests);
    expect(foreignRequests).toBe(0);
    expect(uploads).toEqual([]);
    expect(readdirSync(archiveDirectory)).toEqual([]);
  },
);

test("refuses unverified TLS for a source outside the TLS policy before sending a request", async () => {
  routes["/git"] = () => new Response("git-bytes");
  routes["/metadata"] = () => new Response("metadata-bytes");
  const { uploads } = transport({ git: `${origin()}/git`, metadata: `${origin()}/metadata` });
  const { result } = resolve({ noSslVerify: true });
  await expect(result).rejects.toThrow("GitHub API URL must use HTTPS");
  expect(seen).toEqual([]);
  expect(uploads).toEqual([]);
  expect(readdirSync(archiveDirectory)).toEqual([]);
});
