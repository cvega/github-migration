/**
 * GHES -> GHEC archive route: offline wire contract.
 *
 * EVERY PAYLOAD IN THIS FILE IS SYNTHETIC. Nothing here is a recording of a
 * GitHub Enterprise Server or GitHub Enterprise Cloud transcript. The shapes
 * are hand-written from what the production clients read and send, so they
 * prove this toolkit's behavior against its own expectations, not that GHES or
 * GHEC behave this way. No sanitized recorded provider fixtures exist in this
 * repository, so none are claimed. See the "Known gaps" list at the bottom.
 *
 * All external I/O goes through one in-process router that replaces
 * `globalThis.fetch` and the Octokit transports. A request to any host the
 * router does not know fails the test, so nothing can reach a live service.
 * Hostnames use the reserved `.invalid` TLD. Tokens are fixed fake strings.
 *
 * Crash images: while the real executor runs against the real SQLite store,
 * the router copies the database at defined wire moments. Reopening a copy is
 * exactly what a hard kill at that moment leaves behind, so the recovery
 * assertions run against checkpoints the executor itself wrote.
 */
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AuthMode,
  Counts,
  Migration,
  MigrationEvent,
  PipelineStep,
} from "$lib/migrate/types";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { type GitHubClients, makeThrottleOptions } from "$lib/server/core/github";
import {
  getMigration,
  insertMigration,
  updateCheckpoint,
} from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { __setArchiveToGhecDependenciesForTests } from "$lib/server/migrate/executors/archive-to-ghec";
import {
  __setGitHubToGhecDependenciesForTests,
  resumeGitHubToGhecMigration,
  runGitHubToGhecMigration,
} from "$lib/server/migrate/executors/github-to-ghec";
import {
  __setArchiveTransportDependenciesForTests,
  waitForArchive,
} from "$lib/server/migrate/github/exports";
import { __setMonitorDependenciesForTests } from "$lib/server/migrate/github/monitor";
import { uploadArchive } from "$lib/server/migrate/github/upload";
import { restart } from "$lib/server/migrate/manager";
import { recoverMigrationRuns } from "$lib/server/migrate/runs/recovery";

const SOURCE_TOKEN = "synthetic-source-token";
const TARGET_TOKEN = "synthetic-target-token";
const GHES = "ghes.synthetic.invalid";
const GHES_API = `https://${GHES}/api/v3`;
const ATTACKER = "attacker.synthetic.invalid";
const GHEC_API = "https://api.github.com";
const ORG_DATABASE_ID = 4242;
const GIT_EXPORT_ID = 101;
const METADATA_EXPORT_ID = 102;
const IMPORT_ID = "MIG_SYNTHETIC_1";
const GIT_BYTES = Uint8Array.from({ length: 64 }, (_, i) => (i * 7) % 251);
const METADATA_BYTES = Uint8Array.from({ length: 48 }, (_, i) => (i * 13) % 241);
const COUNTS: Counts = {
  commits: 12,
  branches: 2,
  tags: 1,
  issues: 3,
  pullRequests: 2,
  releases: 1,
};

type Outcome = "accept" | "reject" | "lost";
type StartOutcome = "accept" | "lost" | "graphql-error" | "blank-id";

interface WireEntry {
  host: string;
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
  /** A GraphQL operation name, when the request is one. */
  operation?: string;
}

interface Scenario {
  ghesVersion: string;
  gitExport: Outcome;
  metadataExport: Outcome;
  /** The state reported once the first "pending" poll has been served. */
  exportState: "exported" | "failed";
  archiveLocation: (id: number) => string;
  /** When set, the blob request answers with this redirect location. */
  blobRedirect?: string;
  /** Serve blobs behind one same-origin redirect. */
  sameOriginHop?: boolean;
  startImport: StartOutcome;
  importStates: string[];
}

function defaultScenario(): Scenario {
  return {
    ghesVersion: "3.15.2",
    gitExport: "accept",
    metadataExport: "accept",
    exportState: "exported",
    archiveLocation: (id) => `https://${GHES}/blobs/${id}`,
    startImport: "accept",
    importStates: ["IN_PROGRESS", "SUCCEEDED"],
  };
}

class SyntheticWire {
  readonly log: WireEntry[] = [];
  readonly images = new Map<string, Uint8Array>();
  private statusPolls = new Map<string, number>();
  private importPolls = 0;
  private imageNames = new Set<string>();

  constructor(readonly scenario: Scenario) {}

  count(predicate: (entry: WireEntry) => boolean): number {
    return this.log.filter(predicate).length;
  }

  hosts(): string[] {
    return [...new Set(this.log.map((entry) => entry.host))];
  }

  private capture(name: string): void {
    if (this.imageNames.has(name)) return;
    this.imageNames.add(name);
    this.images.set(name, getDb().serialize());
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input as string, init);
    const url = new URL(request.url);
    const contentType = request.headers.get("content-type") ?? "";
    const raw = request.method === "GET" ? null : new Uint8Array(await request.arrayBuffer());
    const body: unknown = raw
      ? contentType.includes("json")
        ? JSON.parse(new TextDecoder().decode(raw))
        : raw
      : null;
    const entry: WireEntry = {
      host: url.host,
      method: request.method,
      path: url.pathname,
      authorization: request.headers.get("authorization"),
      body,
    };
    if (url.pathname === "/graphql" && body && typeof body === "object" && "query" in body) {
      const query = String((body as { query: string }).query);
      entry.operation =
        /createMigrationSource/.test(query) ? "createMigrationSource"
        : /startRepositoryMigration\(/.test(query) ? "startRepositoryMigration"
        : /node\(id/.test(query) ? "getRepositoryMigration"
        : /databaseId/.test(query) ? "organizationDatabaseId"
        : /organization\(login/.test(query) ? "organizationId"
        : "unknown";
    }
    this.log.push(entry);
    return this.route(entry, url);
  };

  private route(entry: WireEntry, url: URL): Response {
    if (entry.host === GHES) return this.ghes(entry);
    if (entry.host === "api.github.com" && entry.operation) return this.ghec(entry);
    if (entry.host === "uploads.github.com" && entry.method === "POST") {
      const name = url.searchParams.get("name");
      expect(url.pathname).toBe(`/organizations/${ORG_DATABASE_ID}/gei/archive`);
      return Response.json({ uri: `gei://synthetic-archive/${name}` });
    }
    throw new Error(`Synthetic wire has no route for ${entry.method} ${entry.host}${entry.path}`);
  }

  private ghes(entry: WireEntry): Response {
    const { scenario } = this;
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    if (entry.path === "/api/v3/meta") {
      this.capture("preflight");
      return json({ installed_version: scenario.ghesVersion });
    }
    if (entry.method === "POST" && entry.path === "/api/v3/orgs/acme/migrations") {
      const isGit = (entry.body as { exclude_metadata?: boolean }).exclude_metadata === true;
      if (!isGit) this.capture("source_export");
      const outcome = isGit ? scenario.gitExport : scenario.metadataExport;
      if (outcome === "reject") return json({ message: "Validation Failed" }, 422);
      if (outcome === "lost") return json({ message: "Upstream disconnected" }, 502);
      return json({ id: isGit ? GIT_EXPORT_ID : METADATA_EXPORT_ID }, 201);
    }
    const status = /^\/api\/v3\/orgs\/acme\/migrations\/(\d+)$/.exec(entry.path);
    if (status?.[1]) {
      this.capture("archive_upload");
      const polls = (this.statusPolls.get(status[1]) ?? 0) + 1;
      this.statusPolls.set(status[1], polls);
      return json({ id: Number(status[1]), state: polls === 1 ? "pending" : scenario.exportState });
    }
    const archive = /^\/api\/v3\/orgs\/acme\/migrations\/(\d+)\/archive$/.exec(entry.path);
    if (archive?.[1]) {
      // GHES answers the archive request with a redirect to the blob.
      return new Response(null, {
        status: 302,
        headers: { location: scenario.archiveLocation(Number(archive[1])) },
      });
    }
    const blob = /^\/blobs\/(hop\/)?(\d+)$/.exec(entry.path);
    if (blob?.[2]) {
      if (scenario.blobRedirect) {
        return new Response(null, { status: 302, headers: { location: scenario.blobRedirect } });
      }
      if (scenario.sameOriginHop && !blob[1]) {
        return new Response(null, { status: 302, headers: { location: `/blobs/hop/${blob[2]}` } });
      }
      const bytes = Number(blob[2]) === GIT_EXPORT_ID ? GIT_BYTES : METADATA_BYTES;
      return new Response(bytes, {
        headers: { "content-length": String(bytes.byteLength) },
      });
    }
    throw new Error(`Synthetic GHES has no route for ${entry.method} ${entry.path}`);
  }

  private ghec(entry: WireEntry): Response {
    const { scenario } = this;
    const data = (value: unknown) => Response.json({ data: value });
    switch (entry.operation) {
      case "organizationId":
        return data({ organization: { id: "ORG_SYNTHETIC" } });
      case "organizationDatabaseId":
        return data({ organization: { databaseId: ORG_DATABASE_ID } });
      case "createMigrationSource":
        return data({ createMigrationSource: { migrationSource: { id: "MS_SYNTHETIC" } } });
      case "startRepositoryMigration": {
        this.capture("ghec_starting");
        if (scenario.startImport === "lost") {
          return Response.json({ message: "Upstream disconnected" }, { status: 502 });
        }
        if (scenario.startImport === "graphql-error") {
          return Response.json({ data: null, errors: [{ message: "Something went wrong" }] });
        }
        return data({
          startRepositoryMigration: {
            repositoryMigration: { id: scenario.startImport === "blank-id" ? " " : IMPORT_ID },
          },
        });
      }
      case "getRepositoryMigration": {
        this.capture("monitoring");
        const states = scenario.importStates;
        const state = states[Math.min(this.importPolls, states.length - 1)];
        this.importPolls += 1;
        if (state === "unavailable") return Response.json({ message: "Not Found" }, { status: 404 });
        return data({
          node: {
            state,
            repositoryName: "widget",
            warningsCount: 0,
            failureReason: state === "FAILED" ? "synthetic import failure" : "",
            migrationLogUrl: "",
          },
        });
      }
      default:
        throw new Error(`Synthetic GHEC has no GraphQL operation ${entry.operation}`);
    }
  }
}

/**
 * Octokit clients built like the production factory (same retry and throttling
 * plugins and options, `makeThrottleOptions()`), served by the synthetic router.
 * The throttling plugin spaces writes one second apart per throttle group, so
 * each call gets its own group; that keeps the suite fast without changing any
 * request the call sites send, including their `retries: 0` opt-outs.
 */
const ContractOctokit = Octokit.plugin(retry, throttling);

function clientsFor(wire: SyntheticWire): GitHubClients {
  const create = (token: string, baseUrl: string) =>
    new ContractOctokit({
      auth: token,
      baseUrl,
      throttle: { ...makeThrottleOptions(), id: Bun.randomUUIDv7() },
      retry: { enabled: true },
      request: { fetch: wire.fetch },
    });
  const source = (): ReturnType<typeof create> => create(SOURCE_TOKEN, GHES_API);
  const target = (): ReturnType<typeof create> => create(TARGET_TOKEN, GHEC_API);
  return {
    source: { request: (...args: Parameters<typeof wire.fetch>) => source().request(...(args as [string])) },
    sourceGraphql: (...args: unknown[]) => (source().graphql as (...a: unknown[]) => unknown)(...args),
    target: { request: (...args: Parameters<typeof wire.fetch>) => target().request(...(args as [string])) },
    targetGraphql: (...args: unknown[]) => (target().graphql as (...a: unknown[]) => unknown)(...args),
    getSourceToken: async () => SOURCE_TOKEN,
    getTargetToken: async () => TARGET_TOKEN,
  } as unknown as GitHubClients;
}

function persistedRecord(id: string): Migration {
  return {
    id,
    batchId: null,
    githubMigrationId: null,
    sourceProvider: "github",
    sourceApiUrl: GHES_API,
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: GHEC_API,
    sourceOrg: "acme",
    sourceRepo: "widget",
    targetOrg: "cloud",
    targetRepo: "widget",
    state: "running",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: new Date(Date.now() - 60_000).toISOString(),
    completedAt: null,
    elapsedSeconds: null,
    authMode: null,
    requestOptions: JSON.stringify({
      sourceApiUrl: GHES_API,
      sourceRepo: "acme/widget",
      targetProfileId: "ghec",
      targetOrg: "cloud",
      targetRepo: "widget",
      noSslVerify: false,
    }),
  };
}

interface Harness {
  directory: string;
  archiveDirectory: string;
  checkpoints: string[];
  events: MigrationEvent[];
  restoreAll: () => void;
}

let harness: Harness;
const savedFetch = globalThis.fetch;
const savedEnv = {
  GITHUB_SOURCE_TOKEN: process.env.GITHUB_SOURCE_TOKEN,
  GHEC_TARGET_TOKEN: process.env.GHEC_TARGET_TOKEN,
  ARCHIVE_DIR: process.env.ARCHIVE_DIR,
};

function restoreEnvironment(): void {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeEach(() => {
  const directory = mkdtempSync(join(tmpdir(), "ghes-ghec-contract-"));
  const archiveDirectory = join(directory, "archives");
  // Server-configured credentials are the only durable recovery credentials.
  process.env.GITHUB_SOURCE_TOKEN = SOURCE_TOKEN;
  process.env.GHEC_TARGET_TOKEN = TARGET_TOKEN;
  process.env.ARCHIVE_DIR = archiveDirectory;
  initStore(":memory:", [migrateStore, authStore]);
  harness = {
    directory,
    archiveDirectory,
    checkpoints: [],
    events: [],
    restoreAll: () => {},
  };
});

afterEach(() => {
  harness.restoreAll();
  globalThis.fetch = savedFetch;
  restoreEnvironment();
  closeStore();
  rmSync(harness.directory, { recursive: true, force: true });
});

/** The real checkpoint writer, plus a record of the order the executors wrote them. */
function recordingCheckpoint(
  id: string,
  step: PipelineStep,
  extras?: { authMode?: AuthMode; githubMigrationId?: string },
): void {
  harness.checkpoints.push(extras?.githubMigrationId ? `${step}:${extras.githubMigrationId}` : step);
  updateCheckpoint(id, step, extras);
}

/**
 * Wire the executors to the synthetic router. The clients, the archive transport
 * and the GHEC import calls are real; only preflight lookups that are not part
 * of this contract (org/repo existence, counts, size) and polling delays are
 * substituted.
 */
function install(wire: SyntheticWire): void {
  globalThis.fetch = wire.fetch as typeof fetch;
  const clients = clientsFor(wire);
  const restoreExports = __setArchiveTransportDependenciesForTests({
    // Real polling, with the 60 s interval removed.
    waitForArchive: (client, org, id, signal) => waitForArchive(client, org, id, signal, 0),
    // Real upload wire code, never the real uploads host.
    uploadArchive: (archive, name, org, token, _url, signal) =>
      uploadArchive(archive, name, org, token, "https://uploads.github.com", signal),
  });
  const restoreMonitor = __setMonitorDependenciesForTests({
    wait: async () => {},
    doesRepoExist: async () => true,
    getRepoCounts: async () => COUNTS,
  });
  const restoreExecutor = __setGitHubToGhecDependenciesForTests({
    createClients: () => clients,
    resolveSourceAuth: () => ({ token: SOURCE_TOKEN }),
    resolveTargetAuth: () => ({ token: TARGET_TOKEN }),
    doesOrgExist: async () => true,
    doesRepoExist: async () => false,
    getRepoCounts: async () => COUNTS,
    getRepoSize: async () => 2_048,
    updateCheckpoint: recordingCheckpoint,
  });
  const restoreImport = __setArchiveToGhecDependenciesForTests({
    updateCheckpoint: recordingCheckpoint,
  });
  harness.restoreAll = () => {
    restoreImport();
    restoreExecutor();
    restoreMonitor();
    restoreExports();
  };
}

function runOptions(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sourceApiUrl: GHES_API,
    sourceRepo: "acme/widget",
    targetOrg: "cloud",
    emit: (event: MigrationEvent) => harness.events.push(event),
    ...overrides,
  };
}

function startMigration(id: string, overrides: Record<string, unknown> = {}) {
  insertMigration(persistedRecord(id));
  return runGitHubToGhecMigration(runOptions(id, overrides));
}

function row(id: string) {
  return getDb()
    .query<{ pipeline_step: string | null; github_migration_id: string | null; state: string }, [string]>(
      "SELECT pipeline_step, github_migration_id, state FROM migrations WHERE id = ?",
    )
    .get(id);
}

function containsSecret(bytes: Uint8Array | string): boolean {
  const haystack = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("latin1");
  return haystack.includes(SOURCE_TOKEN) || haystack.includes(TARGET_TOKEN);
}

describe("GHES -> GHEC archive transport (synthetic wire)", () => {
  test("exports, downloads, uploads and starts the import with origin-scoped credentials", async () => {
    const wire = new SyntheticWire(defaultScenario());
    install(wire);

    const result = await startMigration("transport", { lockSource: true, skipReleases: true });

    expect(result).toMatchObject({ state: "succeeded", githubMigrationId: IMPORT_ID });
    expect(result.targetCounts).toEqual(COUNTS);

    // Separate Git and metadata exports with distinct flags.
    const exports = wire.log.filter((e) => e.method === "POST" && e.path.endsWith("/migrations"));
    expect(exports.map((e) => e.body)).toMatchObject([
      { repositories: ["widget"], exclude_metadata: true },
      {
        repositories: ["widget"],
        exclude_git_data: true,
        exclude_releases: true,
        lock_repositories: true,
        exclude_owner_projects: true,
      },
    ]);

    // Credentials stay with their own origin; the archive host never sees the target token.
    for (const entry of wire.log) {
      const token = entry.host === GHES ? SOURCE_TOKEN : TARGET_TOKEN;
      expect(entry.authorization).toMatch(new RegExp(`^(Bearer|token) ${token}$`));
    }
    expect(wire.hosts().sort()).toEqual(["api.github.com", GHES, "uploads.github.com"].sort());

    // Uploaded bodies are the downloaded bytes, under the org-scoped upload path.
    const uploads = wire.log.filter((e) => e.host === "uploads.github.com");
    expect(uploads.map((u) => u.path)).toEqual([
      `/organizations/${ORG_DATABASE_ID}/gei/archive`,
      `/organizations/${ORG_DATABASE_ID}/gei/archive`,
    ]);
    expect(uploads.map((u) => Array.from(u.body as Uint8Array))).toEqual([
      Array.from(GIT_BYTES),
      Array.from(METADATA_BYTES),
    ]);

    // The import starts from the uploaded URIs, not from the GHES archive URLs.
    const start = wire.log.find((e) => e.operation === "startRepositoryMigration");
    expect(start?.body).toMatchObject({
      variables: {
        sourceRepositoryUrl: `https://${GHES}/acme/widget`,
        repositoryName: "widget",
        gitArchiveUrl: "gei://synthetic-archive/git-archive.tar.gz",
        metadataArchiveUrl: "gei://synthetic-archive/metadata-archive.tar.gz",
        accessToken: SOURCE_TOKEN,
        githubPat: TARGET_TOKEN,
        lockSource: true,
        skipReleases: true,
        continueOnError: true,
      },
    });

    // Remote-write order: both exports, downloads, uploads, the import, then monitoring.
    const stage = (entry: WireEntry) =>
      entry.operation
        ? entry.operation
        : entry.host === "uploads.github.com"
          ? "upload"
          : entry.path.startsWith("/blobs/")
            ? "download"
            : entry.method === "POST"
              ? "export"
              : "status";
    const stages = wire.log.map(stage);
    const first = (name: string) => stages.indexOf(name);
    const last = (name: string) => stages.lastIndexOf(name);
    expect(last("export")).toBeLessThan(first("download"));
    expect(last("download")).toBeLessThan(first("upload"));
    expect(last("upload")).toBeLessThan(first("startRepositoryMigration"));
    expect(first("startRepositoryMigration")).toBeLessThan(first("getRepositoryMigration"));

    // Durable checkpoints: ambiguous windows are checkpointed before the writes happen.
    expect(harness.checkpoints).toEqual([
      "preflight",
      "source_export",
      "archive_upload",
      "ghec_starting",
      `monitoring:${IMPORT_ID}`,
      "post_migration",
    ]);
    expect(row("transport")).toMatchObject({
      pipeline_step: "post_migration",
      github_migration_id: IMPORT_ID,
    });

    // The scratch directory is removed and no credential is persisted or emitted.
    expect(readdirSync(harness.archiveDirectory)).toEqual([]);
    expect(containsSecret(getDb().serialize())).toBe(false);
    expect(containsSecret(JSON.stringify(harness.events))).toBe(false);
  });

  test("direct passthrough hands the GHES archive URLs to the importer without download or upload", async () => {
    const wire = new SyntheticWire(defaultScenario());
    install(wire);

    const result = await startMigration("passthrough", { directPassthrough: true });

    expect(result).toMatchObject({ state: "succeeded", githubMigrationId: IMPORT_ID });
    expect(wire.count((e) => e.path.startsWith("/blobs/"))).toBe(0);
    expect(wire.count((e) => e.host === "uploads.github.com")).toBe(0);
    expect(wire.log.find((e) => e.operation === "startRepositoryMigration")?.body).toMatchObject({
      variables: {
        gitArchiveUrl: `https://${GHES}/blobs/${GIT_EXPORT_ID}`,
        metadataArchiveUrl: `https://${GHES}/blobs/${METADATA_EXPORT_ID}`,
        accessToken: SOURCE_TOKEN,
      },
    });
    expect(harness.checkpoints).toEqual([
      "preflight",
      "source_export",
      "archive_upload",
      "ghec_starting",
      `monitoring:${IMPORT_ID}`,
      "post_migration",
    ]);
  });

  test("follows a same-origin archive redirect with the source token", async () => {
    const wire = new SyntheticWire({ ...defaultScenario(), sameOriginHop: true });
    install(wire);

    const result = await startMigration("same-origin-hop");

    expect(result.state).toBe("succeeded");
    const hops = wire.log.filter((e) => e.path.startsWith("/blobs/hop/"));
    expect(hops).toHaveLength(2);
    for (const hop of hops) expect(hop.authorization).toBe(`Bearer ${SOURCE_TOKEN}`);
  });

  test("refuses a cross-origin archive redirect before any credential or upload leaves", async () => {
    const wire = new SyntheticWire({
      ...defaultScenario(),
      blobRedirect: `https://${ATTACKER}/steal`,
    });
    install(wire);

    const result = await startMigration("cross-origin-redirect");

    // The router has no route for the attacker host and logs every request it receives.
    expect(wire.hosts()).not.toContain(ATTACKER);
    expect(wire.count((e) => e.host === "uploads.github.com")).toBe(0);
    expect(wire.count((e) => e.operation === "startRepositoryMigration")).toBe(0);
    // Both source exports were accepted, so the outcome needs review rather than a retry.
    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Source exports were accepted; check the source exports before restarting",
      githubMigrationId: null,
    });
    expect(row("cross-origin-redirect")?.pipeline_step).toBe("archive_upload");
    expect(readdirSync(harness.archiveDirectory)).toEqual([]);
  });

  test("direct passthrough refuses a cross-origin archive location before the import starts", async () => {
    const wire = new SyntheticWire({
      ...defaultScenario(),
      archiveLocation: (id) =>
        id === GIT_EXPORT_ID ? `https://${GHES}/blobs/${id}` : `https://${ATTACKER}/blobs/${id}`,
    });
    install(wire);

    const result = await startMigration("passthrough-origin", { directPassthrough: true });

    expect(wire.hosts()).not.toContain(ATTACKER);
    expect(wire.count((e) => e.operation === "startRepositoryMigration")).toBe(0);
    expect(result).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: null,
    });
    expect(row("passthrough-origin")?.pipeline_step).toBe("archive_upload");
  });
});

describe("GHES export outcomes (synthetic wire)", () => {
  test("a GHES below 3.15 fails before any remote write", async () => {
    const wire = new SyntheticWire({ ...defaultScenario(), ghesVersion: "3.14.9" });
    install(wire);

    const result = await startMigration("old-ghes");

    expect(result.state).toBe("failed");
    expect(wire.count((e) => e.method === "POST")).toBe(0);
    expect(harness.checkpoints).toEqual(["preflight"]);
    expect(row("old-ghes")?.github_migration_id).toBeNull();
  });

  test.each([
    {
      name: "a definitive Git export rejection",
      scenario: { gitExport: "reject" as const },
      state: "failed",
      posts: 1,
    },
    {
      name: "a lost Git export response",
      scenario: { gitExport: "lost" as const },
      state: "reconciliation_required",
      posts: 1,
    },
    {
      name: "a lost metadata export response after the Git export was accepted",
      scenario: { metadataExport: "lost" as const },
      state: "reconciliation_required",
      posts: 2,
    },
    {
      name: "a metadata export rejection after the Git export was accepted",
      scenario: { metadataExport: "reject" as const },
      state: "reconciliation_required",
      posts: 2,
    },
  ])("$name stops with $state after $posts export write(s)", async ({ scenario, state, posts }) => {
    const wire = new SyntheticWire({ ...defaultScenario(), ...scenario });
    install(wire);

    const result = await startMigration("export-outcome");

    expect(result.state).toBe(state);
    expect(wire.count((e) => e.method === "POST")).toBe(posts);
    // No second submission, no download, no import.
    expect(wire.count((e) => e.host !== GHES)).toBe(0);
    expect(wire.count((e) => e.method === "GET" && e.path.includes("/migrations/"))).toBe(0);
    expect(result.githubMigrationId).toBeNull();
    expect(row("export-outcome")?.pipeline_step).toBe("source_export");
  });

  test("a failed GHES export after both writes were accepted requires review, not a rerun", async () => {
    const wire = new SyntheticWire({ ...defaultScenario(), exportState: "failed" });
    install(wire);

    const result = await startMigration("export-failed");

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Source exports were accepted; check the source exports before restarting",
    });
    expect(wire.count((e) => e.method === "POST")).toBe(2);
    expect(wire.count((e) => e.path.startsWith("/blobs/"))).toBe(0);
    expect(row("export-failed")?.pipeline_step).toBe("archive_upload");
  });
});

describe("GHEC archive import outcomes (synthetic wire)", () => {
  test.each([
    { outcome: "a lost start response", startImport: "lost" as const },
    { outcome: "a GraphQL error on start", startImport: "graphql-error" as const },
    { outcome: "a blank import ID", startImport: "blank-id" as const },
  ])("$outcome leaves the import unresolved without a second submission", async ({ startImport }) => {
    const wire = new SyntheticWire({ ...defaultScenario(), startImport });
    install(wire);

    const result = await startMigration("ambiguous-start");

    expect(result).toMatchObject({
      state: "reconciliation_required",
      failureReason: "GHEC import outcome is unknown; check the target before restarting",
      githubMigrationId: null,
    });
    expect(wire.count((e) => e.operation === "startRepositoryMigration")).toBe(1);
    expect(wire.count((e) => e.operation === "getRepositoryMigration")).toBe(0);
    expect(row("ambiguous-start")).toMatchObject({
      pipeline_step: "ghec_starting",
      github_migration_id: null,
    });
    expect(containsSecret(getDb().serialize())).toBe(false);
  });

  test("a terminal GHEC failure is a failed migration that keeps its import ID", async () => {
    const wire = new SyntheticWire({ ...defaultScenario(), importStates: ["IN_PROGRESS", "FAILED"] });
    install(wire);

    const result = await startMigration("ghec-failed");

    expect(result).toMatchObject({
      state: "failed",
      failureReason: "Migration failed on GHEC",
      githubMigrationId: IMPORT_ID,
    });
    expect(row("ghec-failed")?.github_migration_id).toBe(IMPORT_ID);
  });
});

describe("recovery from crash images taken during a real run (synthetic wire)", () => {
  async function recordImages(): Promise<Map<string, Uint8Array>> {
    const wire = new SyntheticWire(defaultScenario());
    install(wire);
    const result = await startMigration("recorded-run");
    expect(result.state).toBe("succeeded");
    expect([...wire.images.keys()].sort()).toEqual(
      ["archive_upload", "ghec_starting", "monitoring", "preflight", "source_export"].sort(),
    );
    harness.restoreAll();
    return wire.images;
  }

  function reopen(image: Uint8Array): void {
    closeStore();
    const path = join(harness.directory, `crash-${Bun.randomUUIDv7()}.db`);
    writeFileSync(path, image);
    initStore(path, [migrateStore, authStore]);
  }

  test("the images hold the checkpoint the executor had written at each wire moment", async () => {
    const images = await recordImages();
    const checkpoint = (name: string) => {
      const database = Database.deserialize(images.get(name) ?? new Uint8Array());
      try {
        return database
          .query("SELECT pipeline_step, github_migration_id, state FROM migrations")
          .get();
      } finally {
        database.close();
      }
    };
    const running = (step: string, githubMigrationId: string | null = null) => ({
      pipeline_step: step,
      github_migration_id: githubMigrationId,
      state: "running",
    });
    expect({
      preflight: checkpoint("preflight"),
      source_export: checkpoint("source_export"),
      archive_upload: checkpoint("archive_upload"),
      ghec_starting: checkpoint("ghec_starting"),
      monitoring: checkpoint("monitoring"),
    }).toEqual({
      preflight: running("preflight"),
      source_export: running("source_export"),
      archive_upload: running("archive_upload"),
      ghec_starting: running("ghec_starting"),
      monitoring: running("monitoring", IMPORT_ID),
    });
  });

  test.each([
    { image: "preflight", state: "failed", relaunch: false },
    { image: "source_export", state: "reconciliation_required", relaunch: false },
    { image: "archive_upload", state: "reconciliation_required", relaunch: false },
    { image: "ghec_starting", state: "reconciliation_required", relaunch: false },
    { image: "monitoring", state: "running", relaunch: true },
  ])("restarting after a crash at $image yields $state", async ({ image, state, relaunch }) => {
    const images = await recordImages();
    const saved = images.get(image);
    if (!saved) throw new Error(`missing crash image ${image}`);
    reopen(saved);
    const launched: Migration[] = [];

    recoverMigrationRuns({
      validateScope: () => null,
      launchRecoveredPipeline: (migration) => {
        launched.push(migration);
        return true;
      },
      drainQueue: () => {},
    });

    expect(getMigration("recorded-run")?.state).toBe(state);
    expect(launched.map((m) => m.githubMigrationId)).toEqual(relaunch ? [IMPORT_ID] : []);
    if (state === "reconciliation_required") {
      expect(() => restart("recorded-run", {})).toThrow("reconciliation_required");
      expect(getMigration("recorded-run")?.githubMigrationId).toBeNull();
    }
  });

  test("a recovered acknowledged import resumes monitoring only, from the saved identity", async () => {
    const images = await recordImages();
    const saved = images.get("monitoring");
    if (!saved) throw new Error("missing crash image monitoring");
    reopen(saved);
    const launched: Migration[] = [];
    recoverMigrationRuns({
      validateScope: () => null,
      launchRecoveredPipeline: (migration) => {
        launched.push(migration);
        return true;
      },
      drainQueue: () => {},
    });
    const [recovered] = launched;
    if (!recovered) throw new Error("the acknowledged import was not recovered");
    expect(recovered).toMatchObject({
      githubMigrationId: IMPORT_ID,
      sourceApiUrl: GHES_API,
      targetApiUrl: GHEC_API,
      sourceOrg: "acme",
      targetOrg: "cloud",
      authMode: "env-pat",
    });

    const wire = new SyntheticWire({ ...defaultScenario(), importStates: ["IN_PROGRESS", "SUCCEEDED"] });
    install(wire);
    const created = mock((options: unknown) => options);
    const clients = clientsFor(wire);
    harness.restoreAll();
    const restoreExecutor = __setGitHubToGhecDependenciesForTests({
      createClients: (options) => {
        created(options);
        return clients;
      },
      resolveSourceAuth: () => ({ token: SOURCE_TOKEN }),
      resolveTargetAuth: () => ({ token: TARGET_TOKEN }),
    });
    const restoreMonitor = __setMonitorDependenciesForTests({
      wait: async () => {},
      doesRepoExist: async () => true,
      getRepoCounts: async () => COUNTS,
    });
    globalThis.fetch = wire.fetch as typeof fetch;

    try {
      const result = await resumeGitHubToGhecMigration(recovered, (e) => harness.events.push(e));

      expect(result).toMatchObject({ state: "succeeded", targetCounts: COUNTS });
      expect(created).toHaveBeenCalledTimes(1);
      expect(created.mock.calls[0]?.[0]).toMatchObject({
        sourceApiUrl: GHES_API,
        targetApiUrl: GHEC_API,
        noSslVerify: false,
      });
      // Monitoring reads the import; nothing is exported, uploaded or submitted again.
      expect(wire.hosts()).toEqual(["api.github.com"]);
      expect(new Set(wire.log.map((e) => e.operation))).toEqual(new Set(["getRepositoryMigration"]));
    } finally {
      restoreExecutor();
      restoreMonitor();
    }
  });

  test("an acknowledged import that can no longer be observed needs review and keeps its ID", async () => {
    const images = await recordImages();
    const saved = images.get("monitoring");
    if (!saved) throw new Error("missing crash image monitoring");
    reopen(saved);
    const record = getMigration("recorded-run");
    if (!record) throw new Error("missing migration");

    const wire = new SyntheticWire({ ...defaultScenario(), importStates: ["unavailable"] });
    install(wire);
    harness.restoreAll();
    const restoreExecutor = __setGitHubToGhecDependenciesForTests({
      createClients: () => clientsFor(wire),
      resolveSourceAuth: () => ({ token: SOURCE_TOKEN }),
      resolveTargetAuth: () => ({ token: TARGET_TOKEN }),
    });
    const restoreMonitor = __setMonitorDependenciesForTests({
      wait: async () => {},
      doesRepoExist: async () => true,
      getRepoCounts: async () => COUNTS,
    });
    globalThis.fetch = wire.fetch as typeof fetch;
    try {
      const result = await resumeGitHubToGhecMigration(record, () => {});
      expect(result).toMatchObject({
        state: "reconciliation_required",
        failureReason: "GHEC import outcome is unknown; check the target before restarting",
        githubMigrationId: IMPORT_ID,
      });
      expect(wire.count((e) => Boolean(e.operation) && e.operation !== "getRepositoryMigration")).toBe(0);
    } finally {
      restoreExecutor();
      restoreMonitor();
    }
  });

  test("request-scoped credentials are never a durable recovery path", async () => {
    delete process.env.GITHUB_SOURCE_TOKEN;
    delete process.env.GHEC_TARGET_TOKEN;
    const wire = new SyntheticWire(defaultScenario());
    install(wire);
    const result = await startMigration("request-credentials", {
      sourceToken: SOURCE_TOKEN,
      targetToken: TARGET_TOKEN,
    });
    expect(result.state).toBe("succeeded");
    const image = wire.images.get("monitoring");
    if (!image) throw new Error("missing crash image monitoring");
    harness.restoreAll();
    reopen(image);
    expect(getMigration("request-credentials")?.authMode).toBe("request-pat");

    recoverMigrationRuns({
      validateScope: () => null,
      launchRecoveredPipeline: () => {
        throw new Error("A request-credential import must not be resumed");
      },
      drainQueue: () => {},
    });

    expect(getMigration("request-credentials")).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: IMPORT_ID,
    });
  });
});

/*
 * Known gaps (not covered here, and not claimed as covered):
 *
 * - No recorded provider fixtures. There are no sanitized recordings of a GHES
 *   export, archive download, GEI upload, or GHEC `startRepositoryMigration` /
 *   migration status exchange in the repository, and none were fabricated.
 *   Producing them needs an authorized disposable GHES (3.15 or newer) and GHEC
 *   organization, which this issue does not authorize.
 * - The route has no live contract: archive bytes are synthetic, so tar.gz
 *   validity, GHES archive size/timeout behavior, GEI acceptance of the upload
 *   and fidelity of the migrated data are all unverified.
 * - Preflight lookups (organization and repository existence, counts, size)
 *   are substituted; they are not part of the archive contract.
 * - Multipart (>100 MiB) upload and ambiguous upload responses are covered by
 *   `upload.test.ts`, not by this wire contract.
 */
