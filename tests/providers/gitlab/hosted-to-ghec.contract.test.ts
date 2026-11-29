/**
 * GitLab.com -> GHEC: offline route contract from hosted project export through
 * GHEC archive upload, import and recovery (beads nj1.14).
 *
 * EVERY PROVIDER RESPONSE IN THIS FILE IS SYNTHETIC. Nothing here is a recording
 * of a GitLab.com, GitHub-owned storage or GHEC exchange. Shapes follow the
 * official API documentation listed, with the assumptions this contract makes,
 * in `hosted-to-ghec.assumptions.md` beside this file. The archive is the shared
 * locally generated fixture from `self-managed-migration.fixture.ts`.
 *
 * All provider I/O goes through one in-process router: the GitLab client's
 * transport, the Octokit transport and `globalThis.fetch` (archive upload). A
 * request to any origin the router does not serve fails the test, so nothing
 * reaches a live service. The executor, GitLab client, archive download, GHEC
 * upload, importer mutations, monitor, checkpoint writes, recovery
 * classification and settlement are the production code against a real SQLite
 * store. Only the poll delays are removed.
 *
 * Crash images: the router serializes the database at each wire moment. Reopening
 * a copy is what a hard kill at that moment leaves behind, so the recovery
 * assertions run against checkpoints the executor itself wrote.
 */
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthInput, Counts, Migration, MigrationEvent } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { type GitHubTargetClients, makeThrottleOptions } from "$lib/server/core/github";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { getEvents, insertEvent } from "$lib/server/migrate/database/events";
import { getMigration, insertMigration } from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import {
  __setGitLabToGhecDependenciesForTests,
  runGitLabToGhecMigration,
} from "$lib/server/migrate/executors/gitlab-to-ghec";
import { createRunningMigration } from "$lib/server/migrate/executors/native-to-ghec";
import {
  getExecutorForMigration,
  getRegisteredMigrationExecutor,
} from "$lib/server/migrate/executors/registry";
import { __setMonitorDependenciesForTests } from "$lib/server/migrate/github/monitor";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { createMigrationRunFinisher } from "$lib/server/migrate/runs/finish";
import { recoverMigrationRuns } from "$lib/server/migrate/runs/recovery";
import { serializeRequestOptions } from "$lib/server/migrate/validate";
import { downloadGitLabArchive } from "$lib/server/source/gitlab/archive";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { getMigrationExecutor } from "$lib/source-provider";
import {
  fixtureArchive,
  makeFixtureBundle,
  selfManagedTiers,
} from "./self-managed-migration.fixture";

// Synthetic hosted-to-GHEC fixture set v1.
const GITLAB = "https://gitlab.com";
const GITLAB_API = `${GITLAB}/api/v4`;
const GHEC_API = "https://api.github.com";
const UPLOADS = "https://uploads.github.com";
const SOURCE_TOKEN = "synthetic-gitlab-com-token";
const TARGET_TOKEN = "synthetic-ghec-token";
const REQUEST_TARGET_TOKEN = "synthetic-request-scoped-ghec-token";
const PROJECT = "fixture-enterprise/subgroup/widget";
const EXPORT_PATH = `/api/v4/projects/${encodeURIComponent(PROJECT)}/export`;
const TARGET_ORG = "fixture-target";
const TARGET_REPO = "imported-widget";
const ORG_DATABASE_ID = 4242;
const ORG_NODE_ID = "O_synthetic";
const MIGRATION_SOURCE_ID = "MS_synthetic";
const IMPORT_ID = "RM_synthetic";
const ARCHIVE_URI = "gei://archive/00000000-0000-4000-8000-000000000001";
/** What the fixture archive holds: two commits, two branches, a tag, an issue and a merge request. */
const TARGET_COUNTS: Counts = {
  commits: 2,
  branches: 2,
  tags: 1,
  issues: 1,
  pullRequests: 1,
  releases: 0,
};
const MIGRATION_ID = "hosted-ghec-contract";

type Origin = "gitlab.com" | "api.github.com" | "uploads.github.com";
type Operation =
  | "organizationDatabaseId"
  | "organizationId"
  | "createMigrationSource"
  | "startRepositoryMigration"
  | "getRepositoryMigration"
  | "repoCounts"
  | "abortRepositoryMigration";

interface WireEntry {
  origin: Origin;
  method: string;
  path: string;
  privateToken: string | null;
  authorization: string | null;
  redirect: RequestRedirect;
  body: unknown;
  operation?: Operation;
}

interface Scenario {
  exportStart: "accept" | "lost";
  /** Served in order; the last state repeats. */
  exportStates: string[];
  orgExists: boolean;
  importStart: "accept" | "lost" | "blank-id";
  /** Served in order; the last state repeats. `unavailable` answers 404. */
  importStates: string[];
  targetCounts: "available" | "unavailable";
  /** Called as each import status read is served. */
  onStatusRead?: (reads: number) => void;
}

function scenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    exportStart: "accept",
    exportStates: ["queued", "started", "finished"],
    orgExists: true,
    importStart: "accept",
    importStates: ["IN_PROGRESS", "SUCCEEDED"],
    targetCounts: "available",
    ...overrides,
  };
}

function operationOf(query: string): Operation | undefined {
  if (query.includes("createMigrationSource(")) return "createMigrationSource";
  if (query.includes("startRepositoryMigration(")) return "startRepositoryMigration";
  if (query.includes("abortRepositoryMigration(")) return "abortRepositoryMigration";
  if (query.includes("node(id")) return "getRepositoryMigration";
  if (query.includes("repoCounts")) return "repoCounts";
  if (query.includes("databaseId")) return "organizationDatabaseId";
  if (query.includes("organization(login")) return "organizationId";
  return undefined;
}

class SyntheticWire {
  readonly log: WireEntry[] = [];
  readonly images = new Map<string, Uint8Array>();
  private exportStates: string[];
  private statusReads = 0;
  private lastImportState: string | null = null;

  constructor(
    readonly scenario: Scenario,
    private readonly archive: Uint8Array<ArrayBuffer>,
  ) {
    this.exportStates = [...scenario.exportStates];
  }

  count(predicate: (entry: WireEntry) => boolean): number {
    return this.log.filter(predicate).length;
  }

  operations(): Operation[] {
    return this.log.flatMap((entry) => (entry.operation ? [entry.operation] : []));
  }

  stages(): string[] {
    return this.log.map((entry) => {
      // The two count lookups of one poll run concurrently, so they share a stage.
      if (entry.operation === "repoCounts" || entry.path.endsWith("/commits")) return "counts";
      if (entry.operation) return entry.operation;
      if (entry.origin === "uploads.github.com") return "upload";
      if (entry.origin === "api.github.com") return `${entry.method} ${entry.path}`;
      if (entry.method === "POST") return "export";
      return entry.path.endsWith("/download") ? "download" : "export status";
    });
  }

  private capture(name: string): void {
    if (!this.images.has(name)) this.images.set(name, getDb().serialize());
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input as string, init);
    const url = new URL(request.url);
    const raw = request.method === "GET" ? null : new Uint8Array(await request.arrayBuffer());
    const json = (request.headers.get("content-type") ?? "").includes("json");
    const body: unknown =
      raw && raw.length > 0 ? (json ? JSON.parse(new TextDecoder().decode(raw)) : raw) : null;
    const entry: WireEntry = {
      origin: url.host as Origin,
      method: request.method,
      path: url.pathname,
      privateToken: request.headers.get("private-token"),
      authorization: request.headers.get("authorization"),
      redirect: request.redirect,
      body,
    };
    if (url.origin === GHEC_API && url.pathname === "/graphql") {
      entry.operation = operationOf(String((body as { query?: unknown })?.query ?? ""));
    }
    this.log.push(entry);
    if (url.origin === GITLAB) return this.gitlab(entry);
    if (url.origin === GHEC_API) return entry.operation ? this.graphql(entry) : this.rest(entry);
    if (url.origin === UPLOADS) return this.upload(entry, url);
    throw new Error(`Synthetic wire has no route for ${request.method} ${url.origin}`);
  };

  private gitlab(entry: WireEntry): Response {
    if (entry.method === "POST" && entry.path === EXPORT_PATH) {
      this.capture("source_export_requested");
      if (this.scenario.exportStart === "lost") {
        return Response.json({ message: "502 Bad Gateway" }, { status: 502 });
      }
      return Response.json({ message: "202 Accepted" }, { status: 202 });
    }
    if (entry.method === "GET" && entry.path === EXPORT_PATH) {
      this.capture("source_export");
      const state =
        (this.exportStates.length > 1 ? this.exportStates.shift() : this.exportStates[0]) ?? "none";
      return Response.json({
        id: 1,
        path_with_namespace: PROJECT,
        export_status: state,
        ...(state === "finished"
          ? {
              _links: {
                api_url: `${GITLAB_API}/projects/1/export/download`,
                web_url: `${GITLAB}/${PROJECT}/download_export`,
              },
            }
          : {}),
      });
    }
    if (entry.method === "GET" && entry.path === `${EXPORT_PATH}/download`) {
      this.capture("source_export_ready");
      return new Response(this.archive, {
        headers: {
          "Content-Type": "application/gzip",
          "Content-Length": String(this.archive.byteLength),
        },
      });
    }
    throw new Error(`Synthetic GitLab.com has no route for ${entry.method} ${entry.path}`);
  }

  private repositoryVisible(): boolean {
    return this.statusReads > 0 && !this.lastImportState?.startsWith("FAILED");
  }

  private rest(entry: WireEntry): Response {
    const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });
    if (entry.method === "GET" && entry.path === `/orgs/${TARGET_ORG}`) {
      this.capture("preflight");
      return this.scenario.orgExists
        ? Response.json({ login: TARGET_ORG, id: ORG_DATABASE_ID })
        : notFound();
    }
    if (entry.method === "GET" && entry.path === `/repos/${TARGET_ORG}/${TARGET_REPO}`) {
      return this.repositoryVisible()
        ? Response.json({ name: TARGET_REPO, full_name: `${TARGET_ORG}/${TARGET_REPO}` })
        : notFound();
    }
    if (entry.method === "GET" && entry.path === `/repos/${TARGET_ORG}/${TARGET_REPO}/commits`) {
      if (this.scenario.targetCounts === "unavailable") return notFound();
      const page = (n: number) => `<${GHEC_API}/repositories/1/commits?per_page=1&page=${n}>`;
      return Response.json([{ sha: "0".repeat(40) }], {
        headers: { Link: `${page(2)}; rel="next", ${page(TARGET_COUNTS.commits)}; rel="last"` },
      });
    }
    throw new Error(`Synthetic GHEC REST has no route for ${entry.method} ${entry.path}`);
  }

  private graphql(entry: WireEntry): Response {
    const data = (value: unknown) => Response.json({ data: value });
    switch (entry.operation) {
      case "organizationDatabaseId":
        return data({ organization: { databaseId: ORG_DATABASE_ID } });
      case "organizationId":
        return data({ organization: { id: ORG_NODE_ID } });
      case "createMigrationSource":
        return data({
          createMigrationSource: { migrationSource: { id: MIGRATION_SOURCE_ID } },
        });
      case "startRepositoryMigration":
        this.capture("ghec_starting");
        if (this.scenario.importStart === "lost") {
          return Response.json({ message: "Upstream disconnected" }, { status: 502 });
        }
        return data({
          startRepositoryMigration: {
            repositoryMigration: { id: this.scenario.importStart === "blank-id" ? " " : IMPORT_ID },
          },
        });
      case "getRepositoryMigration": {
        this.capture("monitoring");
        const states = this.scenario.importStates;
        const state = states[Math.min(this.statusReads, states.length - 1)] ?? "UNKNOWN";
        this.statusReads += 1;
        this.scenario.onStatusRead?.(this.statusReads);
        if (state === "unavailable")
          return Response.json({ message: "Not Found" }, { status: 404 });
        this.lastImportState = state;
        return data({
          node: {
            id: IMPORT_ID,
            state,
            repositoryName: TARGET_REPO,
            warningsCount: 0,
            failureReason: state.startsWith("FAILED") ? "synthetic import failure" : "",
            migrationLogUrl: "",
          },
        });
      }
      case "repoCounts":
        if (this.scenario.targetCounts === "unavailable") {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        return data({
          repository: {
            refs: { totalCount: TARGET_COUNTS.branches },
            tags: { totalCount: TARGET_COUNTS.tags },
            issues: { totalCount: TARGET_COUNTS.issues },
            pullRequests: { totalCount: TARGET_COUNTS.pullRequests },
            releases: { totalCount: TARGET_COUNTS.releases },
          },
        });
      case "abortRepositoryMigration":
        return data({ abortRepositoryMigration: { success: true } });
      default:
        throw new Error("Synthetic GHEC received an unexpected GraphQL operation");
    }
  }

  private upload(entry: WireEntry, url: URL): Response {
    if (entry.method === "POST" && entry.path === `/organizations/${ORG_DATABASE_ID}/gei/archive`) {
      this.capture("archive_upload");
      return Response.json({
        guid: ARCHIVE_URI.slice(14),
        uri: ARCHIVE_URI,
        name: url.searchParams.get("name"),
      });
    }
    throw new Error(`Synthetic upload host has no route for ${entry.method} ${entry.path}`);
  }
}

/**
 * Octokit clients built like the production factory (same retry and throttling
 * plugins, `makeThrottleOptions()`), served by the synthetic router. The
 * throttling plugin spaces GraphQL calls one second apart per group, so each
 * GraphQL call gets its own group. That keeps the suite fast without changing
 * any request, including the `retries: 0` opt-outs on the import mutations.
 */
const ContractOctokit = Octokit.plugin(retry, throttling);

function targetClients(wire: SyntheticWire, auth: AuthInput, apiUrl: string): GitHubTargetClients {
  if (!auth.token) throw new Error("The contract uses a static target token");
  const token = auth.token;
  const create = () =>
    new ContractOctokit({
      auth: token,
      baseUrl: apiUrl,
      throttle: { ...makeThrottleOptions(), id: Bun.randomUUIDv7() },
      retry: { enabled: true },
      request: { fetch: wire.fetch },
    });
  const target = create();
  return {
    target,
    targetGraphql: ((query: string, variables?: Record<string, unknown>) =>
      create().graphql(query, variables)) as GitHubTargetClients["targetGraphql"],
    getTargetToken: async () => token,
  };
}

let directory: string;
let archive: Uint8Array<ArrayBuffer>;
let restorers: Array<() => void> = [];
const savedFetch = globalThis.fetch;

beforeAll(async () => {
  archive = await fixtureArchive(selfManagedTiers[0], await makeFixtureBundle());
});

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "gitlab-com-ghec-contract-"));
  // The importer and monitor log retries and unavailable counts by design.
  for (const method of ["warn", "log"] as const) {
    const spy = spyOn(console, method).mockImplementation(() => {});
    restorers.push(() => spy.mockRestore());
  }
  initStore(":memory:", [migrateStore]);
});

afterEach(() => {
  for (const restore of restorers.reverse()) restore();
  restorers = [];
  globalThis.fetch = savedFetch;
  closeStore();
  rmSync(directory, { recursive: true, force: true });
});

interface Installed {
  wire: SyntheticWire;
  createdClients: Array<{ token: string | undefined; apiUrl: string }>;
  restore: () => void;
}

/** Wire the production executor to the synthetic router. Only poll delays are removed. */
function install(wire: SyntheticWire): Installed {
  const archiveDirectory = join(directory, "archives");
  const createdClients: Installed["createdClients"] = [];
  globalThis.fetch = wire.fetch as typeof fetch;
  const source = new GitLabClient({
    baseUrl: GITLAB,
    token: SOURCE_TOKEN,
    maxRetries: 0,
    fetch: wire.fetch,
  });
  const restoreExecutor = __setGitLabToGhecDependenciesForTests({
    getSourceClient: () => source,
    resolveTargetAuth: (requestToken) => ({ token: requestToken ?? TARGET_TOKEN }),
    createClients: (auth, apiUrl) => {
      createdClients.push({ token: auth.token, apiUrl });
      return targetClients(wire, auth, apiUrl);
    },
    downloadArchive: (client, path, signal) =>
      downloadGitLabArchive(client, path, signal, {
        config: { archiveDirectory, maxArchiveBytes: 1024 * 1024, downloadTimeoutMs: 5_000 },
        newId: () => Bun.randomUUIDv7(),
      }),
    wait: async () => {},
  });
  const restoreMonitor = __setMonitorDependenciesForTests({
    wait: async () => {},
    fetch: async () => {
      throw new Error("No migration log is fetched in this contract");
    },
  });
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    restoreMonitor();
    restoreExecutor();
    globalThis.fetch = savedFetch;
  };
  restorers.push(restore);
  return { wire, createdClients, restore };
}

const plan = {
  id: MIGRATION_ID,
  sourceProvider: "gitlab",
  sourceApiUrl: GITLAB_API,
  sourceRepo: PROJECT,
  // Admitted destination; recovery rejects saved options that omit it.
  targetProfileId: "ghec",
  targetOrg: TARGET_ORG,
  targetRepo: TARGET_REPO,
  targetRepoVisibility: "private",
  skipReleases: true,
} as const;

/** Admit the row as the manager does, then run the registered executor. */
function startMigration(
  overrides: { targetToken?: string; signal?: AbortSignal } = {},
  events: MigrationEvent[] = [],
) {
  const row = createRunningMigration({
    request: plan,
    sourceProvider: plan.sourceProvider,
    sourceApiUrl: GITLAB_API,
    targetProfile: requireMigrationTargetProfile("ghec"),
  });
  row.requestOptions = serializeRequestOptions(plan);
  insertMigration(row);
  const result = getRegisteredMigrationExecutor(row).run({
    ...plan,
    ...overrides,
    emit: (event) => {
      insertEvent(event);
      events.push(event);
    },
  });
  return { row, result };
}

function settle(result: Migration): void {
  const claim = activeMigrationRuns.claim(result.id);
  if (!claim) throw new Error("Synthetic run could not be claimed");
  createMigrationRunFinisher(() => {}).settleResult(result.id, claim.token, result);
}

function checkpoint(id = MIGRATION_ID) {
  return getDb()
    .query<
      {
        state: string;
        pipeline_step: string | null;
        source_export_id: string | null;
        github_migration_id: string | null;
      },
      [string]
    >(
      "SELECT state, pipeline_step, source_export_id, github_migration_id FROM migrations WHERE id = ?",
    )
    .get(id);
}

function archiveFiles(): string[] {
  try {
    return readdirSync(join(directory, "archives"));
  } catch {
    return [];
  }
}

function expectNoDurableSecrets(): void {
  const durable = Buffer.from(getDb().serialize()).toString("latin1");
  for (const secret of [SOURCE_TOKEN, TARGET_TOKEN, REQUEST_TARGET_TOKEN]) {
    expect(durable).not.toContain(secret);
  }
}

function recover(): Migration[] {
  const launched: Migration[] = [];
  recoverMigrationRuns({
    validateScope: () => null,
    launchRecoveredPipeline: (migration) => {
      launched.push(migration);
      return true;
    },
    drainQueue: () => {},
  });
  return launched;
}

describe("GitLab.com -> GHEC route (synthetic wire)", () => {
  test("the route is registered for GitLab.com sources to GHEC, separately from GHES", () => {
    expect(getMigrationExecutor("gitlab", "ghec", GITLAB_API)).toBe("gitlab-native");
    expect(getMigrationExecutor("gitlab", "ghes", GITLAB_API)).toBe("gitlab-ghes");
  });

  test("exports from GitLab.com, uploads the archive to GHEC storage, imports and records target counts", async () => {
    const { wire, createdClients } = install(new SyntheticWire(scenario(), archive));
    const events: MigrationEvent[] = [];
    const { result } = startMigration({}, events);
    const migration = await result;

    expect(migration).toMatchObject({
      state: "succeeded",
      githubMigrationId: IMPORT_ID,
      sourceApiUrl: GITLAB_API,
      targetCounts: TARGET_COUNTS,
      sourceCounts: null,
    });

    // Order of remote work: target admission, one export, polling, download,
    // upload, importer setup, one submission, then status and count reads only.
    expect(wire.stages()).toEqual([
      `GET /orgs/${TARGET_ORG}`,
      `GET /repos/${TARGET_ORG}/${TARGET_REPO}`,
      "export",
      "export status",
      "export status",
      "export status",
      "download",
      "organizationDatabaseId",
      "upload",
      "organizationId",
      "createMigrationSource",
      "startRepositoryMigration",
      ...[1, 2].flatMap(() => [
        "getRepositoryMigration",
        `GET /repos/${TARGET_ORG}/${TARGET_REPO}`,
        "counts",
        "counts",
      ]),
    ]);

    // Credentials are scoped to their own origin. The GitLab.com token is sent
    // only in PRIVATE-TOKEN to gitlab.com, never followed through a redirect,
    // and never reaches any GitHub host, header or body.
    for (const entry of wire.log) {
      if (entry.origin === "gitlab.com") {
        expect(entry.privateToken).toBe(SOURCE_TOKEN);
        expect(entry.authorization).toBeNull();
        expect(entry.redirect).toBe("manual");
      } else {
        expect(entry.privateToken).toBeNull();
        expect(entry.authorization).toMatch(new RegExp(`^(Bearer|token) ${TARGET_TOKEN}$`));
        expect(JSON.stringify(entry.body ?? null)).not.toContain(SOURCE_TOKEN);
      }
    }
    expect(createdClients).toEqual([{ token: TARGET_TOKEN, apiUrl: GHEC_API }]);

    // The uploaded body is the downloaded export, byte for byte, under the org database ID.
    const [upload] = wire.log.filter((entry) => entry.origin === "uploads.github.com");
    expect(upload?.path).toBe(`/organizations/${ORG_DATABASE_ID}/gei/archive`);
    expect(Buffer.from(upload?.body as Uint8Array).equals(Buffer.from(archive))).toBe(true);
    // The local archive is removed once it has been handed off.
    expect(archiveFiles()).toEqual([]);

    // Importer setup: a GITLAB migration source, then the archive import.
    const variables = (operation: Operation) =>
      (
        wire.log.find((entry) => entry.operation === operation)?.body as {
          variables: Record<string, unknown>;
        }
      )?.variables;
    expect(variables("createMigrationSource")).toMatchObject({
      ownerId: ORG_NODE_ID,
      type: "GITLAB",
    });
    expect(variables("startRepositoryMigration")).toMatchObject({
      sourceId: MIGRATION_SOURCE_ID,
      ownerId: ORG_NODE_ID,
      sourceRepositoryUrl: `${GITLAB}/${PROJECT}`,
      repositoryName: TARGET_REPO,
      gitArchiveUrl: ARCHIVE_URI,
      metadataArchiveUrl: null,
      githubPat: TARGET_TOKEN,
      continueOnError: true,
      skipReleases: true,
      targetRepoVisibility: "private",
      lockSource: false,
    });
    expect(variables("startRepositoryMigration")?.accessToken).not.toBe(SOURCE_TOKEN);
    expect(variables("getRepositoryMigration")).toEqual({ id: IMPORT_ID });

    // Durable checkpoints: each ambiguous window is recorded before its remote write.
    const stepAt = (name: string) => {
      const database = Database.deserialize(wire.images.get(name) ?? new Uint8Array());
      try {
        return database
          .query("SELECT pipeline_step, source_export_id, github_migration_id FROM migrations")
          .get();
      } finally {
        database.close();
      }
    };
    const at = (step: string, exportId: string | null, importId: string | null = null) => ({
      pipeline_step: step,
      source_export_id: exportId,
      github_migration_id: importId,
    });
    expect({
      preflight: stepAt("preflight"),
      source_export_requested: stepAt("source_export_requested"),
      source_export: stepAt("source_export"),
      source_export_ready: stepAt("source_export_ready"),
      archive_upload: stepAt("archive_upload"),
      ghec_starting: stepAt("ghec_starting"),
      monitoring: stepAt("monitoring"),
    }).toEqual({
      preflight: at("preflight", null),
      source_export_requested: at("source_export", null),
      source_export: at("source_export", "gitlab"),
      source_export_ready: at("source_export_ready", "gitlab"),
      archive_upload: at("archive_upload", "gitlab"),
      ghec_starting: at("ghec_starting", "gitlab"),
      // The import ID is durable before the first status read.
      monitoring: at("monitoring", "gitlab", IMPORT_ID),
    });

    settle(migration);
    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state: "succeeded",
      githubMigrationId: IMPORT_ID,
      targetCounts: TARGET_COUNTS,
      authMode: "env-pat",
    });
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(["step", "snapshot", "phase_change", "complete"]),
    );
    expect(getEvents(MIGRATION_ID).length).toBe(events.length);
    expectNoDurableSecrets();
  });

  test("a missing target organization fails admission before any GitLab.com export", async () => {
    const { wire } = install(new SyntheticWire(scenario({ orgExists: false }), archive));
    const migration = await startMigration().result;

    expect(migration).toMatchObject({ state: "failed", githubMigrationId: null });
    expect(wire.stages()).toEqual([`GET /orgs/${TARGET_ORG}`]);
    expect(checkpoint()).toMatchObject({ pipeline_step: "preflight", source_export_id: null });
  });

  test("a GHES target profile is refused before any provider request", async () => {
    const { wire } = install(new SyntheticWire(scenario(), archive));
    restorers.push(
      __setGitLabToGhecDependenciesForTests({
        requireTargetProfile: () => ({
          id: "ghes",
          platform: "ghes",
          displayName: "GHES",
          apiUrl: "https://ghes.synthetic.invalid/api/v3",
          webUrl: "https://ghes.synthetic.invalid",
          organizations: [],
        }),
        getSourceClient: () =>
          new GitLabClient({ baseUrl: GITLAB, token: SOURCE_TOKEN, fetch: wire.fetch }),
      }),
    );
    await expect(
      runGitLabToGhecMigration({ ...plan, targetProfileId: "ghes", emit: () => {} }),
    ).rejects.toThrow("GitLab-to-GHEC requires a GHEC target");
    expect(wire.log).toEqual([]);
  });

  test("a lost GHEC import response is submitted once and requires reconciliation", async () => {
    const { wire } = install(new SyntheticWire(scenario({ importStart: "lost" }), archive));
    const migration = await startMigration().result;

    expect(migration).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: null,
      failureReason: "GHEC import outcome is unknown; check the target before restarting",
    });
    // Neither the SDK nor the executor replays the mutation after a 502.
    expect(wire.count((entry) => entry.operation === "startRepositoryMigration")).toBe(1);
    expect(wire.count((entry) => entry.operation === "getRepositoryMigration")).toBe(0);
    expect(archiveFiles()).toEqual([]);
    settle(migration);
    expect(checkpoint()).toMatchObject({
      state: "reconciliation_required",
      pipeline_step: "ghec_starting",
      github_migration_id: null,
    });

    // Recovery neither relaunches nor resubmits it.
    expect(recover()).toEqual([]);
    const stored = getMigration(MIGRATION_ID) as Migration;
    const before = wire.log.length;
    expect((await getExecutorForMigration(stored).resume(stored, () => {})).state).toBe(
      "reconciliation_required",
    );
    expect(wire.log.length).toBe(before);
  });

  test("an import acknowledged without a usable ID requires reconciliation", async () => {
    const { wire } = install(new SyntheticWire(scenario({ importStart: "blank-id" }), archive));
    const migration = await startMigration().result;

    expect(migration).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: null,
      failureReason: "GHEC import outcome is unknown; check the target before restarting",
    });
    expect(wire.count((entry) => entry.operation === "startRepositoryMigration")).toBe(1);
  });

  test("a lost GitLab.com export response requires reconciliation before any target write", async () => {
    const { wire } = install(new SyntheticWire(scenario({ exportStart: "lost" }), archive));
    const migration = await startMigration().result;

    expect(migration).toMatchObject({
      state: "reconciliation_required",
      failureReason: "Source export outcome is unknown; check the source before restarting",
    });
    expect(wire.count((entry) => entry.origin === "gitlab.com")).toBe(1);
    expect(wire.count((entry) => entry.origin === "uploads.github.com")).toBe(0);
    expect(wire.operations()).toEqual([]);
  });

  test("an import that fails on GHEC settles as failed and records no target counts", async () => {
    install(new SyntheticWire(scenario({ importStates: ["IN_PROGRESS", "FAILED"] }), archive));
    const migration = await startMigration().result;
    settle(migration);

    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state: "failed",
      githubMigrationId: IMPORT_ID,
      failureReason: "Migration failed on GHEC",
      targetCounts: null,
    });
    expect(getEvents(MIGRATION_ID).at(-1)).toMatchObject({ eventType: "failure" });
  });

  test("target counts that cannot be read after success stay unknown, not zero", async () => {
    install(new SyntheticWire(scenario({ targetCounts: "unavailable" }), archive));
    const migration = await startMigration().result;
    settle(migration);

    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state: "succeeded",
      githubMigrationId: IMPORT_ID,
      targetCounts: null,
    });
  });

  test("an acknowledged import that can no longer be observed keeps its ID for review", async () => {
    const { wire } = install(
      new SyntheticWire(scenario({ importStates: ["unavailable"] }), archive),
    );
    const migration = await startMigration().result;

    expect(migration).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: IMPORT_ID,
      failureReason: "GHEC import outcome is unknown; check the target before restarting",
      targetCounts: null,
    });
    // The monitor gives up after its bounded retries; nothing is resubmitted.
    expect(wire.count((entry) => entry.operation === "getRepositoryMigration")).toBe(10);
    expect(wire.count((entry) => entry.operation === "startRepositoryMigration")).toBe(1);
  });

  test("cancelling during monitoring aborts the acknowledged GHEC import by its ID", async () => {
    const controller = new AbortController();
    const { wire } = install(
      new SyntheticWire(
        scenario({
          importStates: ["IN_PROGRESS"],
          onStatusRead: (reads) => {
            if (reads === 1) controller.abort();
          },
        }),
        archive,
      ),
    );
    const migration = await startMigration({ signal: controller.signal }).result;

    expect(migration).toMatchObject({ state: "cancelled", githubMigrationId: IMPORT_ID });
    const abort = wire.log.find((entry) => entry.operation === "abortRepositoryMigration");
    expect((abort?.body as { variables: unknown }).variables).toEqual({ migrationId: IMPORT_ID });
  });
});

describe("GitLab.com -> GHEC recovery from crash images (synthetic wire)", () => {
  async function recordImages(): Promise<Map<string, Uint8Array>> {
    const installed = install(new SyntheticWire(scenario(), archive));
    expect((await startMigration().result).state).toBe("succeeded");
    installed.restore();
    return installed.wire.images;
  }

  function reopen(images: Map<string, Uint8Array>, name: string): void {
    const image = images.get(name);
    if (!image) throw new Error(`Missing crash image ${name}`);
    closeStore();
    const path = join(directory, `crash-${name}.db`);
    writeFileSync(path, image);
    initStore(path, [migrateStore]);
  }

  test.each([
    { image: "preflight", state: "failed", reason: "Server restarted during migration" },
    {
      image: "source_export_requested",
      state: "reconciliation_required",
      reason: "Server restarted with an unresolved remote migration outcome",
    },
    {
      image: "archive_upload",
      state: "reconciliation_required",
      reason: "Server restarted with an unresolved remote migration outcome",
    },
    {
      image: "ghec_starting",
      state: "reconciliation_required",
      reason: "Server restarted with an unresolved remote migration outcome",
    },
  ])("a crash at $image becomes $state and is not relaunched", async ({ image, state, reason }) => {
    const images = await recordImages();
    reopen(images, image);

    expect(recover()).toEqual([]);
    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state,
      failureReason: reason,
      githubMigrationId: null,
    });
  });

  test.each(["source_export", "source_export_ready"])(
    "a crash at %s resumes from the acknowledged export without a second export",
    async (image) => {
      const images = await recordImages();
      reopen(images, image);
      const [recovered] = recover();
      if (!recovered) throw new Error("The acknowledged export was not recovered");
      expect(recovered).toMatchObject({
        id: MIGRATION_ID,
        githubMigrationId: null,
        sourceApiUrl: GITLAB_API,
        targetPlatform: "ghec",
        targetProfileId: "ghec",
        targetApiUrl: GHEC_API,
        authMode: "env-pat",
      });
      // Approved nonsecret options survive recovery unchanged.
      expect(recovered.requestOptions).toBe(serializeRequestOptions(plan));

      const { wire } = install(
        new SyntheticWire(scenario({ exportStates: ["finished"] }), archive),
      );
      const result = await getExecutorForMigration(recovered).resume(recovered, insertEvent);

      expect(result).toMatchObject({
        state: "succeeded",
        githubMigrationId: IMPORT_ID,
        targetCounts: TARGET_COUNTS,
      });
      const stages = wire.stages();
      expect(stages).not.toContain("export");
      expect(stages.slice(0, 3)).toEqual(["export status", "download", "organizationDatabaseId"]);
      expect(wire.count((entry) => entry.operation === "startRepositoryMigration")).toBe(1);
      const submission = wire.log.find((entry) => entry.operation === "startRepositoryMigration");
      expect((submission?.body as { variables: unknown }).variables).toMatchObject({
        sourceRepositoryUrl: `${GITLAB}/${PROJECT}`,
        repositoryName: TARGET_REPO,
        gitArchiveUrl: ARCHIVE_URI,
        skipReleases: true,
        targetRepoVisibility: "private",
      });
      settle(result);
      expect(checkpoint()).toMatchObject({ state: "succeeded", github_migration_id: IMPORT_ID });
      expectNoDurableSecrets();
    },
  );

  test("a crash while monitoring resumes monitoring by the saved import ID only", async () => {
    const images = await recordImages();
    reopen(images, "monitoring");
    const [recovered] = recover();
    if (!recovered) throw new Error("The acknowledged import was not recovered");
    expect(recovered).toMatchObject({
      githubMigrationId: IMPORT_ID,
      sourceApiUrl: GITLAB_API,
      targetApiUrl: GHEC_API,
      authMode: "env-pat",
    });

    const { wire, createdClients } = install(new SyntheticWire(scenario(), archive));
    const result = await getExecutorForMigration(recovered).resume(recovered, insertEvent);
    settle(result);

    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state: "succeeded",
      githubMigrationId: IMPORT_ID,
      targetCounts: TARGET_COUNTS,
    });
    // Nothing is exported, downloaded, uploaded or submitted again.
    expect(wire.count((entry) => entry.origin !== "api.github.com")).toBe(0);
    expect(new Set(wire.operations())).toEqual(
      new Set<Operation>(["getRepositoryMigration", "repoCounts"]),
    );
    // Recovery uses the server credential, never a request-scoped one.
    expect(createdClients).toEqual([{ token: TARGET_TOKEN, apiUrl: GHEC_API }]);
  });

  test("an import started with a request-scoped target token is not a durable recovery path", async () => {
    const installed = install(new SyntheticWire(scenario(), archive));
    expect((await startMigration({ targetToken: REQUEST_TARGET_TOKEN }).result).state).toBe(
      "succeeded",
    );
    installed.restore();
    reopen(installed.wire.images, "monitoring");
    expect(getMigration(MIGRATION_ID)?.authMode).toBe("request-pat");

    expect(recover()).toEqual([]);
    expect(getMigration(MIGRATION_ID)).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: IMPORT_ID,
    });
    expectNoDurableSecrets();
  });
});
