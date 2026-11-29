import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { insertSavedMigration as insertMigration } from "$lib/server/migrate/database/saved-destination.fixture";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { retry } from "@octokit/plugin-retry";
import { throttling } from "@octokit/plugin-throttling";
import { Octokit } from "@octokit/rest";
import type { Counts, CreateMigrationRequest } from "$lib/migrate/types";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import type { GitHubTargetClients } from "$lib/server/core/github";
import { getEvents, insertEvent } from "$lib/server/migrate/database/events";
import {
  getMigration,
  getResumableSourceExportId,
} from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import {
  __setBitbucketToGhecDependenciesForTests,
  resumeBitbucketToGhecMigration,
  runBitbucketToGhecMigration,
} from "$lib/server/migrate/executors/bitbucket-to-ghec";
import { createRunningMigration } from "$lib/server/migrate/executors/native-to-ghec";
import { __setMonitorDependenciesForTests } from "$lib/server/migrate/github/monitor";
import {
  downloadBitbucketArchive,
  type SftpArchiveClient,
} from "$lib/server/source/bitbucket/archive";
import { BitbucketServerClient } from "$lib/server/source/bitbucket/client";

// Hand-authored synthetic protocol examples, not provider recordings or a native archive.
const archiveBytes = Buffer.from("synthetic opaque Bitbucket archive\0\xff\n", "latin1");
const hostKey = Buffer.from("synthetic SFTP host key");
const counts: Counts = {
  commits: 4,
  branches: 2,
  tags: 1,
  issues: 0,
  pullRequests: 3,
  releases: 0,
};
const profile: MigrationTargetProfile = {
  id: "ghec",
  platform: "ghec",
  displayName: "GHEC",
  apiUrl: "https://api.github.com",
  webUrl: "https://github.com",
  organizations: [],
};
const request: CreateMigrationRequest & { id: string } = {
  id: "synthetic-bbdc-ghec",
  sourceProvider: "bitbucket-server",
  sourceRepo: "PLATFORM/payments-api",
  targetOrg: "cloud",
  targetRepo: "payments-renamed",
  targetProfileId: "ghec",
  skipReleases: true,
  targetRepoVisibility: "private",
  lockSource: false,
};

type Fault =
  | "none"
  | "export-response-lost"
  | "import-response-lost"
  | "invalid-import-id"
  | "truncated-sftp"
  | "monitor-unavailable"
  | "counts-unavailable";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "synthetic-bbdc-ghec-"));
  let fault: Fault = "none";
  let exportPolls = 0;
  let importStarted = false;
  let downloads = 0;
  let uploads = 0;
  let sftpEnds = 0;
  const sourceRequests: Array<{ method: string; path: string; body: unknown }> = [];
  const targetRequests: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const checkpoints: Array<{
    step: string;
    sourceExportId: string | null;
    importId: string | null;
  }> = [];
  const unexpected: string[] = [];
  const source = new BitbucketServerClient({
    baseUrl: "https://bitbucket.example.com/context",
    username: "synthetic",
    password: "synthetic",
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input.toString());
      const method = init?.method ?? "GET";
      const path = url.pathname;
      sourceRequests.push({
        method,
        path,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      const row = getDb()
        .query<{ pipeline_step: string; source_export_id: string | null }, []>(
          "SELECT pipeline_step, source_export_id FROM migrations",
        )
        .get();
      if (method === "POST" && path === "/context/rest/api/1.0/migration/exports") {
        expect(row).toEqual({ pipeline_step: "source_export", source_export_id: null });
        if (fault === "export-response-lost")
          throw new Error("Synthetic lost export acknowledgement");
        return Response.json({ id: 41 });
      }
      if (method === "GET" && path === "/context/rest/api/1.0/migration/exports/41") {
        expect(row?.source_export_id).toBe("41");
        return Response.json({
          id: 41,
          state: exportPolls++ ? "COMPLETED" : "RUNNING",
          progress: { percentage: 50, message: "Authorization: Bearer synthetic-private-marker" },
        });
      }
      unexpected.push(`${method} ${url}`);
      throw new Error("Unexpected synthetic source request");
    },
  });
  const TargetClient = Octokit.plugin(retry, throttling);
  const target = new TargetClient({
    auth: "synthetic-target",
    baseUrl: profile.apiUrl,
    throttle: { enabled: false },
    request: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const method = init?.method ?? "GET";
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        targetRequests.push({ method, path: url.pathname, body });
        if (url.origin !== profile.apiUrl) {
          unexpected.push(`${method} ${url}`);
          throw new Error("Unexpected synthetic target origin");
        }
        if (method === "GET" && url.pathname === "/orgs/cloud")
          return Response.json({ login: "cloud" });
        if (method === "GET" && url.pathname === "/repos/cloud/payments-renamed") {
          return Response.json(
            importStarted ? { name: "payments-renamed" } : { message: "Not Found" },
            { status: importStarted ? 200 : 404 },
          );
        }
        if (method === "GET" && url.pathname === "/repos/cloud/payments-renamed/commits") {
          expect(url.searchParams.get("per_page")).toBe("1");
          return Response.json([{ sha: "synthetic-commit" }], {
            headers: {
              link: '<https://api.github.com/repos/cloud/payments-renamed/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repos/cloud/payments-renamed/commits?per_page=1&page=4>; rel="last"',
            },
          });
        }
        if (method === "POST" && url.pathname === "/graphql") {
          const query = String(body.query);
          if (query.includes("databaseId"))
            return Response.json({ data: { organization: { databaseId: 7 } } });
          if (query.includes("organization(login:"))
            return Response.json({ data: { organization: { id: "SYNTHETIC_ORG" } } });
          if (query.includes("createMigrationSource"))
            return Response.json({
              data: { createMigrationSource: { migrationSource: { id: "SYNTHETIC_SOURCE" } } },
            });
          if (query.includes("mutation startRepositoryMigration")) {
            const row = checkpoint();
            checkpoints.push(row);
            expect(row).toEqual({ step: "ghec_starting", sourceExportId: "41", importId: null });
            importStarted = true;
            if (fault === "import-response-lost")
              throw new Error("Synthetic lost import acknowledgement");
            return Response.json({
              data: {
                startRepositoryMigration: {
                  repositoryMigration: {
                    id: fault === "invalid-import-id" ? "" : "SYNTHETIC_IMPORT",
                  },
                },
              },
            });
          }
          if (query.includes("node(id:")) {
            checkpoints.push(checkpoint());
            if (fault === "monitor-unavailable")
              return Response.json({ message: "Forbidden" }, { status: 403 });
            return Response.json({
              data: {
                node: {
                  state: "SUCCEEDED",
                  repositoryName: "payments-renamed",
                  warningsCount: 0,
                  failureReason: "",
                  migrationLogUrl: "",
                },
              },
            });
          }
          if (query.includes("query repoCounts")) {
            if (fault === "counts-unavailable")
              return Response.json({ message: "Forbidden" }, { status: 403 });
            return Response.json({
              data: {
                repository: {
                  refs: { totalCount: counts.branches },
                  tags: { totalCount: counts.tags },
                  issues: { totalCount: counts.issues },
                  pullRequests: { totalCount: counts.pullRequests },
                  releases: { totalCount: counts.releases },
                },
              },
            });
          }
        }
        unexpected.push(`${method} ${url}`);
        throw new Error("Unexpected synthetic target request");
      },
    },
  });
  const clients: GitHubTargetClients = {
    target,
    targetGraphql: target.graphql,
    getTargetToken: async () => "synthetic-target",
  };
  const sftp: SftpArchiveClient = {
    connect: async (options) => {
      const verifier = options.hostVerifier;
      expect(typeof verifier).toBe("function");
      if (typeof verifier !== "function" || !verifier(hostKey))
        throw new Error("Synthetic host key rejected");
      expect(verifier(Buffer.from("different synthetic host"))).toBe(false);
    },
    stat: async (path) => {
      expect(path).toBe("/synthetic/shared/data/migration/export/Bitbucket_export_41.tar");
      return { size: archiveBytes.length };
    },
    fastGet: async (_remote, local) => {
      downloads++;
      await Bun.write(
        local,
        fault === "truncated-sftp" ? archiveBytes.subarray(0, -1) : archiveBytes,
      );
      return local;
    },
    end: async () => {
      sftpEnds++;
    },
  };
  function checkpoint() {
    const row = getDb()
      .query<{ step: string; sourceExportId: string | null; importId: string | null }, []>(
        "SELECT pipeline_step AS step, source_export_id AS sourceExportId, github_migration_id AS importId FROM migrations",
      )
      .get();
    if (!row) throw new Error("Missing synthetic migration checkpoint");
    return row;
  }
  const restore = __setBitbucketToGhecDependenciesForTests({
    requireTargetProfile: () => profile,
    getSourceClient: () => source,
    resolveTargetAuth: () => ({ token: "synthetic-target" }),
    createClients: () => clients,
    wait: async () => {},
    downloadArchive: (id, signal) =>
      downloadBitbucketArchive(id, signal, {
        config: {
          host: "sftp.invalid",
          port: 22,
          username: "synthetic",
          privateKey: "synthetic-not-a-key",
          hostFingerprint: `SHA256:${createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "")}`,
          sharedHome: "/synthetic/shared",
          archiveDirectory: root,
          maxArchiveBytes: 1024,
        },
        createClient: () => sftp,
        newId: () => "synthetic",
      }),
    uploadArchive: async (archive, name, orgId, token) => {
      uploads++;
      const bytes =
        archive instanceof Blob ? Buffer.from(await archive.arrayBuffer()) : Buffer.from(archive);
      expect(bytes).toEqual(archiveBytes);
      expect([name, orgId, token]).toEqual(["Bitbucket_export_41.tar", "7", "synthetic-target"]);
      return "https://uploads.invalid/synthetic-archive";
    },
  });
  const restoreMonitor = __setMonitorDependenciesForTests({ wait: async () => {} });
  const migration = createRunningMigration({
    request,
    sourceProvider: "bitbucket-server",
    sourceApiUrl: source.apiUrl,
    targetProfile: profile,
  });
  migration.requestOptions = JSON.stringify({
    skipReleases: true,
    targetRepoVisibility: "private",
    lockSource: false,
  });
  insertMigration(migration);
  return {
    root,
    sourceRequests,
    targetRequests,
    checkpoints,
    checkpoint,
    setFault: (value: Fault) => {
      fault = value;
    },
    io: () => ({ downloads, uploads, sftpEnds }),
    run: () => runBitbucketToGhecMigration({ ...request, emit: insertEvent }),
    resume: () => {
      const saved = getMigration(request.id);
      if (!saved) throw new Error("Missing synthetic migration");
      return resumeBitbucketToGhecMigration(saved, insertEvent);
    },
    recover: () => migrateStore.onInit?.(getDb()),
    close: async () => {
      restoreMonitor();
      restore();
      await rm(root, { recursive: true, force: true });
      expect(unexpected).toEqual([]);
    },
  };
}

describe("synthetic Bitbucket Data Center -> GHEC handoff (not recorded evidence)", () => {
  let current: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    initStore(":memory:", [migrateStore]);
    current = await fixture();
  });
  afterEach(async () => {
    try {
      await current?.close();
    } finally {
      closeStore();
    }
  });

  test("preserves archive bytes, import identity/options and synthetic target counts", async () => {
    const result = await current.run();
    expect(result).toMatchObject({
      state: "succeeded",
      githubMigrationId: "SYNTHETIC_IMPORT",
      targetCounts: counts,
    });
    expect(current.sourceRequests).toEqual([
      {
        method: "POST",
        path: "/context/rest/api/1.0/migration/exports",
        body: {
          repositoriesRequest: { includes: [{ projectKey: "PLATFORM", slug: "payments-api" }] },
        },
      },
      ...Array.from({ length: 2 }, () => ({
        method: "GET",
        path: "/context/rest/api/1.0/migration/exports/41",
        body: null,
      })),
    ]);
    const sourceMutation = current.targetRequests.find(({ body }) =>
      String(body.query).includes("createMigrationSource"),
    );
    expect(sourceMutation?.body.variables).toMatchObject({
      type: "BITBUCKET_SERVER",
      ownerId: "SYNTHETIC_ORG",
    });
    const start = current.targetRequests.find(({ body }) =>
      String(body.query).includes("mutation startRepositoryMigration"),
    );
    expect(start?.body.variables).toMatchObject({
      sourceId: "SYNTHETIC_SOURCE",
      ownerId: "SYNTHETIC_ORG",
      sourceRepositoryUrl:
        "https://bitbucket.example.com/context/projects/PLATFORM/repos/payments-api/browse",
      repositoryName: "payments-renamed",
      gitArchiveUrl: "https://uploads.invalid/synthetic-archive",
      metadataArchiveUrl: "https://not-used",
      skipReleases: true,
      targetRepoVisibility: "private",
      lockSource: false,
    });
    expect(current.checkpoints).toEqual([
      { step: "ghec_starting", sourceExportId: "41", importId: null },
      { step: "monitoring", sourceExportId: "41", importId: "SYNTHETIC_IMPORT" },
    ]);
    expect(current.io()).toEqual({ downloads: 1, uploads: 1, sftpEnds: 1 });
    expect(await readdir(current.root)).toEqual([]);
    expect(JSON.stringify(getEvents(request.id))).not.toContain("synthetic-private-marker");
  });

  test("does not repeat an export whose acknowledgement was lost", async () => {
    current.setFault("export-response-lost");
    expect((await current.run()).state).toBe("reconciliation_required");
    current.recover();
    expect(getMigration(request.id)?.state).toBe("reconciliation_required");
    expect((await current.resume()).state).toBe("reconciliation_required");
    expect(current.sourceRequests).toHaveLength(1);
    expect(current.io()).toEqual({ downloads: 0, uploads: 0, sftpEnds: 0 });
    expect(
      current.targetRequests.some(({ body }) =>
        String(body.query).includes("startRepositoryMigration"),
      ),
    ).toBe(false);
  });

  test.each(["import-response-lost", "invalid-import-id"] as const)(
    "does not replay a possibly accepted import: %s",
    async (fault) => {
      current.setFault(fault);
      expect((await current.run()).state).toBe("reconciliation_required");
      expect(current.checkpoint()).toEqual({
        step: "ghec_starting",
        sourceExportId: "41",
        importId: null,
      });
      expect(getResumableSourceExportId(request.id)).toBeNull();
      current.recover();
      expect(getMigration(request.id)?.state).toBe("reconciliation_required");
      expect((await current.resume()).state).toBe("reconciliation_required");
      expect(
        current.targetRequests.filter(({ body }) =>
          String(body.query).includes("mutation startRepositoryMigration"),
        ),
      ).toHaveLength(1);
      expect(current.io()).toEqual({ downloads: 1, uploads: 1, sftpEnds: 1 });
      expect(await readdir(current.root)).toEqual([]);
    },
  );

  test("reconnects to a saved import without another export, download, upload or start", async () => {
    current.setFault("monitor-unavailable");
    expect((await current.run()).state).toBe("reconciliation_required");
    expect(getMigration(request.id)?.githubMigrationId).toBe("SYNTHETIC_IMPORT");
    current.recover();
    const before = current.sourceRequests.length;
    current.setFault("none");
    expect(await current.resume()).toMatchObject({ state: "succeeded", targetCounts: counts });
    expect(current.sourceRequests).toHaveLength(before);
    expect(
      current.targetRequests.filter(({ body }) =>
        String(body.query).includes("mutation startRepositoryMigration"),
      ),
    ).toHaveLength(1);
    expect(current.io()).toEqual({ downloads: 1, uploads: 1, sftpEnds: 1 });
  });

  test("rejects truncated SFTP bytes before upload and resumes the same export", async () => {
    current.setFault("truncated-sftp");
    expect((await current.run()).state).toBe("failed");
    expect(current.io()).toEqual({ downloads: 1, uploads: 0, sftpEnds: 1 });
    expect(await readdir(current.root)).toEqual([]);
    expect(getResumableSourceExportId(request.id)).toBe("41");
    current.recover();
    current.setFault("none");
    expect((await current.resume()).state).toBe("succeeded");
    expect(current.sourceRequests.filter(({ method }) => method === "POST")).toHaveLength(1);
    expect(current.io()).toEqual({ downloads: 2, uploads: 1, sftpEnds: 2 });
  });

  test("keeps unavailable target observations null rather than measured zero", async () => {
    current.setFault("counts-unavailable");
    expect(await current.run()).toMatchObject({ state: "succeeded", targetCounts: null });
  });
});
