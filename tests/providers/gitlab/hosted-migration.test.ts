import { afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempDisposable, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Migration } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { createSingleClient } from "$lib/server/core/github";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { insertEvent } from "$lib/server/migrate/database/events";
import {
  getMigration,
  getRecoverableMigrations,
  insertMigration,
} from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { recoverInterruptedMigrations } from "$lib/server/migrate/runs/startup-recovery";
import { __setArchiveToGhecDependenciesForTests } from "$lib/server/migrate/executors/archive-to-ghec";
import { __setGitLabToGhecDependenciesForTests } from "$lib/server/migrate/executors/gitlab-to-ghec";
import { createRunningMigration } from "$lib/server/migrate/executors/native-to-ghec";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import type { StartMigrationOptions } from "$lib/server/migrate/github/migration-source";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { createMigrationRunFinisher } from "$lib/server/migrate/runs/finish";
import { requestForMigration, serializeRequestOptions } from "$lib/server/migrate/validate";
import { downloadGitLabArchive } from "$lib/server/source/gitlab/archive";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { fixtureArchive, makeFixtureBundle, selfManagedTiers } from "./self-managed-migration.fixture";

// Synthetic hosted fixture set v1. Every GitLab.com exchange below is hand-authored to the
// shape of the documented project export API; no GitLab.com response was recorded, and no
// request leaves the process. These tests establish how the dashboard treats the hosted
// origin, credentials, limits and archive handling. They do not establish that GitLab.com
// behaves this way. The provider network is disabled and each test checks it stayed unused.

const sourceOrigin = "https://gitlab.com";
const sourceToken = "synthetic-hosted-auth";
const signedUrl = "https://storage.example.invalid/export.tar.gz?X-Signature=synthetic-signature";
const targetAuth = { token: "synthetic-target-auth" };
const importId = "local-import-id";
const archiveUrl = "gei://synthetic-archive";
const tier = selfManagedTiers[0];
let bundle: Buffer;

beforeAll(async () => {
  bundle = await makeFixtureBundle();
});
beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(() => closeStore());

type Exchange = {
  method: string;
  url: URL;
  token: string | null;
  redirect: RequestRedirect | undefined;
};
type SourceBehavior = {
  start?: () => Response | Error;
  poll?: () => Response;
  download?: (archive: Uint8Array<ArrayBuffer>) => Response;
};

function setup(directory: string, archive: Uint8Array<ArrayBuffer>, behavior: SourceBehavior = {}) {
  const plan = {
    id: "hosted-contract",
    sourceProvider: "gitlab",
    sourceRepo: "fixture-enterprise/subgroup/widget",
    targetOrg: "fixture-target",
    targetRepo: "imported-widget",
    targetRepoVisibility: "private",
  } as const;
  const exportPath = `/api/v4/projects/${encodeURIComponent(plan.sourceRepo)}/export`;
  const exchanges: Exchange[] = [];
  const states = ["queued", "finished"];
  const source = new GitLabClient({
    baseUrl: sourceOrigin,
    token: sourceToken,
    maxRetries: 0,
    fetch: async (input, init) => {
      const url = new URL(input.toString());
      const method = init?.method ?? "GET";
      exchanges.push({
        method,
        url,
        token: new Headers(init?.headers).get("PRIVATE-TOKEN"),
        redirect: init?.redirect,
      });
      if (url.origin !== sourceOrigin) throw new Error("Unexpected synthetic origin");
      if (method === "POST" && url.pathname === exportPath) {
        const started = behavior.start?.() ?? new Response(null, { status: 202 });
        if (started instanceof Error) throw started;
        return started;
      }
      if (method === "GET" && url.pathname === exportPath) {
        return behavior.poll?.() ?? Response.json({ export_status: states.shift() });
      }
      if (method === "GET" && url.pathname === `${exportPath}/download`) {
        return (
          behavior.download?.(archive) ??
          new Response(archive, {
            headers: {
              "Content-Type": "application/gzip",
              "Content-Length": String(archive.length),
            },
          })
        );
      }
      throw new Error(`Unexpected synthetic GitLab request: ${method} ${url.pathname}`);
    },
  });
  const targetProfile = requireMigrationTargetProfile("ghec");
  const row = createRunningMigration({
    request: plan,
    sourceProvider: plan.sourceProvider,
    sourceApiUrl: source.apiUrl,
    targetProfile,
  });
  row.requestOptions = serializeRequestOptions(requestForMigration(row, plan));
  insertMigration(row);
  const executor = getRegisteredMigrationExecutor(row);
  const submissions: StartMigrationOptions[] = [];
  const monitoredIds: string[] = [];
  const uploads: string[] = [];
  const providerNetwork = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("Provider network is disabled"),
  );
  const restoreSource = __setGitLabToGhecDependenciesForTests({
    getSourceClient: () => source,
    resolveTargetAuth: () => targetAuth,
    createClients: () => {
      const target = createSingleClient(targetAuth, targetProfile.apiUrl, {
        fetch: providerNetwork,
      });
      return {
        target,
        targetGraphql: target.graphql,
        getTargetToken: async () => targetAuth.token,
      };
    },
    doesOrgExist: async () => true,
    doesRepoExist: async () => false,
    downloadArchive: (client, path, signal) =>
      downloadGitLabArchive(client, path, signal, {
        config: {
          archiveDirectory: directory,
          maxArchiveBytes: 1024 * 1024,
          downloadTimeoutMs: 5_000,
        },
        newId: () => plan.id,
      }),
    wait: async () => {},
    getOrgDatabaseId: async () => "1",
    uploadArchive: async (file, name) => {
      if (!(file instanceof Blob)) throw new TypeError("Expected an archive file at upload");
      uploads.push(name);
      return archiveUrl;
    },
    createMigrationSource: async () => "local-source-id",
  });
  const restoreTarget = __setArchiveToGhecDependenciesForTests({
    getOrgId: async () => "local-organization-id",
    startMigration: async (_graphql, options) => {
      submissions.push(options);
      return importId;
    },
    monitor: async ({ githubMigrationId }) => {
      monitoredIds.push(githubMigrationId);
      if (monitoredIds.length === 1) throw new Error("Synthetic monitor interruption");
      return { phase: "SUCCEEDED", finalCounts: null };
    },
    getRepoCounts: async () => {
      throw new Error("No recorded target counts");
    },
  });
  return {
    row,
    exchanges,
    submissions,
    monitoredIds,
    uploads,
    providerNetwork,
    run: () => executor.run({ ...plan, emit: insertEvent }),
    resume: (migration: Migration) => executor.resume(migration, insertEvent),
    [Symbol.dispose]() {
      restoreTarget();
      restoreSource();
      providerNetwork.mockRestore();
    },
  };
}

/** Everything the dashboard persisted or would show for a migration. */
function persistedText(id: string): string {
  const rows = getDb().query("SELECT * FROM migrations WHERE id = ?").all(id);
  const events = getDb().query("SELECT * FROM events WHERE migration_id = ?").all(id);
  return JSON.stringify([rows, events]);
}

function expectNoSecrets(id: string) {
  const text = persistedText(id);
  for (const secret of [sourceToken, targetAuth.token, "synthetic-signature", "storage.example"]) {
    expect(text).not.toContain(secret);
  }
}

test("synthetic GitLab.com export reaches only its origin, hands off the archive, then resumes only monitoring", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  const archive = await fixtureArchive(tier, bundle);
  using migration = setup(directory.path, archive);

  expect(migration.row.sourceApiUrl).toBe("https://gitlab.com/api/v4");
  const interrupted = await migration.run();
  expect(interrupted).toMatchObject({
    state: "reconciliation_required",
    githubMigrationId: importId,
  });
  recoverInterruptedMigrations(getDb());
  const [recoverable] = getRecoverableMigrations();
  if (!recoverable) throw new Error("Acknowledged import was not recoverable");
  expect(recoverable).toMatchObject({
    sourceApiUrl: "https://gitlab.com/api/v4",
    githubMigrationId: importId,
  });
  const result = await migration.resume(recoverable);
  const claim = activeMigrationRuns.claim(result.id);
  if (!claim) throw new Error("Recovered migration could not be claimed");
  createMigrationRunFinisher(() => {}).settleResult(result.id, claim.token, result);

  expect(getMigration(result.id)).toMatchObject({ state: "succeeded", githubMigrationId: importId });
  expect(migration.exchanges.map(({ method, url }) => `${method} ${url.pathname}`)).toEqual(
    ["POST", "GET", "GET", "GET"].map(
      (method, index) =>
        `${method} /api/v4/projects/fixture-enterprise%2Fsubgroup%2Fwidget/export${index === 3 ? "/download" : ""}`,
    ),
  );
  // The hosted token is sent to the GitLab.com origin only, and redirects are never followed.
  expect(migration.exchanges.every(({ token }) => token === sourceToken)).toBe(true);
  expect(migration.exchanges.every(({ redirect }) => redirect === "manual")).toBe(true);
  expect(migration.uploads).toEqual([`GitLab_export_${migration.row.id}.tar.gz`]);
  expect(migration.submissions).toHaveLength(1);
  expect(migration.submissions[0]).toMatchObject({
    sourceRepoUrl: "https://gitlab.com/fixture-enterprise/subgroup/widget",
    gitArchiveUrl: archiveUrl,
    metadataArchiveUrl: "",
  });
  expect(migration.submissions[0]?.sourceToken).not.toBe(sourceToken);
  expect(migration.monitoredIds).toEqual([importId, importId]);
  expect(migration.providerNetwork).not.toHaveBeenCalled();
  expectNoSecrets(migration.row.id);
});

for (const [status, headers] of [
  [401, {}],
  [403, {}],
  [404, {}],
  [429, { "Retry-After": "60", "RateLimit-Reset": "1893456000" }],
] as const) {
  test(`synthetic GitLab.com rejects export creation with HTTP ${status} before any write, so the migration fails without reconciliation`, async () => {
    await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
    using migration = setup(directory.path, new Uint8Array(1), {
      start: () => Response.json({ message: `rejected ${sourceToken}` }, { status, headers }),
    });
    const result = await migration.run();
    expect(result.state).toBe("failed");
    expect(result.failureReason).not.toContain(sourceToken);
    // A rejected export is not retried inside the run, and no target write happened.
    expect(migration.exchanges).toHaveLength(1);
    expect(migration.uploads).toEqual([]);
    expect(migration.submissions).toEqual([]);
    expect(getRecoverableMigrations()).toEqual([]);
    expect(migration.providerNetwork).not.toHaveBeenCalled();
    expectNoSecrets(migration.row.id);
  });
}

test("synthetic GitLab.com gateway failure on export creation is an unknown outcome that needs reconciliation", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  using migration = setup(directory.path, new Uint8Array(1), {
    start: () => new Response(null, { status: 502 }),
  });
  const result = await migration.run();
  expect(result).toMatchObject({
    state: "reconciliation_required",
    failureReason: expect.stringContaining("Source export outcome"),
  });
  recoverInterruptedMigrations(getDb());
  expect(getRecoverableMigrations()).toEqual([]);
  expect(migration.exchanges).toHaveLength(1);
  expect(migration.uploads).toEqual([]);
  expect(migration.submissions).toEqual([]);
});

test("synthetic GitLab.com throttles the archive download without a retry, upload or import", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  using migration = setup(directory.path, new Uint8Array(1), {
    download: () => new Response("slow down", { status: 429, headers: { "Retry-After": "60" } }),
  });
  const result = await migration.run();
  expect(result.state).toBe("failed");
  expect(migration.exchanges.filter(({ url }) => url.pathname.endsWith("/download"))).toHaveLength(1);
  expect(migration.uploads).toEqual([]);
  expect(migration.submissions).toEqual([]);
  expect(await readdir(directory.path)).toEqual([]);
  expectNoSecrets(migration.row.id);
});

test("synthetic GitLab.com redirect to a signed storage URL is not followed and leaks neither the token nor the URL", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  using migration = setup(directory.path, new Uint8Array(1), {
    download: () => new Response(null, { status: 302, headers: { Location: signedUrl } }),
  });
  const result = await migration.run();
  expect(result.state).toBe("failed");
  expect(migration.exchanges.every(({ url }) => url.origin === sourceOrigin)).toBe(true);
  expect(migration.uploads).toEqual([]);
  expect(migration.submissions).toEqual([]);
  expect(await readdir(directory.path)).toEqual([]);
  expectNoSecrets(migration.row.id);
  expect(JSON.stringify(result)).not.toContain("X-Signature");
});

test("synthetic GitLab.com archive over the byte limit is refused before upload and leaves no file", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  const oversized = new Uint8Array(1024 * 1024 + 1);
  using migration = setup(directory.path, oversized);
  const result = await migration.run();
  expect(result.state).toBe("failed");
  expect(migration.uploads).toEqual([]);
  expect(migration.submissions).toEqual([]);
  expect(await readdir(directory.path)).toEqual([]);
});

test("synthetic GitLab.com export that reports failure never downloads or uploads", async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-hosted-"));
  using migration = setup(directory.path, new Uint8Array(1), {
    poll: () => Response.json({ export_status: "failed" }),
  });
  const result = await migration.run();
  expect(result.state).toBe("failed");
  expect(migration.exchanges.some(({ url }) => url.pathname.endsWith("/download"))).toBe(false);
  expect(migration.uploads).toEqual([]);
});
