import { afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Migration, PipelineStep } from "$lib/migrate/types";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { createSingleClient } from "$lib/server/core/github";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { insertEvent } from "$lib/server/migrate/database/events";
import {
  getMigration,
  getRecoverableMigrations,
  insertMigration,
} from "$lib/server/migrate/database/migrations";
import { migrateStore, recoverInterruptedMigrations } from "$lib/server/migrate/database/schema";
import { __setArchiveToGhecDependenciesForTests } from "$lib/server/migrate/executors/archive-to-ghec";
import { __setGitLabToGhecDependenciesForTests } from "$lib/server/migrate/executors/gitlab-to-ghec";
import { createRunningMigration } from "$lib/server/migrate/executors/native-to-ghec";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import type { StartMigrationOptions } from "$lib/server/migrate/github/migration-source";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { createMigrationRunFinisher } from "$lib/server/migrate/runs/finish";
import { serializeRequestOptions } from "$lib/server/migrate/validate";
import { downloadGitLabArchive } from "$lib/server/source/gitlab/archive";
import { GitLabClient } from "$lib/server/source/gitlab/client";
import { collectGitLabApprovalRuleMetric } from "$lib/server/source/gitlab/metrics/approval-rules.collector";
import {
  fixtureArchive,
  git,
  makeFixtureBundle,
  type SelfManagedTier,
  selfManagedTiers,
} from "./self-managed-migration.fixture";

type Boundary = [
  operation: string,
  step: PipelineStep | null,
  exportId: string | null,
  importId: string | null,
];
type Interruption = "source-ack-lost" | "target-ack-lost" | "monitor-interrupted";

const sourceToken = "synthetic-source-auth";
const targetAuth = { token: "synthetic-target-auth" };
const importId = "local-import-id";
const archiveUrl = "gei://synthetic-archive";
const preImportBoundaries: Boundary[] = [
  ["preflight", "preflight", null, null],
  ["start export", "source_export", null, null],
  ["poll queued", "source_export", "gitlab", null],
  ["poll started", "source_export", "gitlab", null],
  ["poll finished", "source_export", "gitlab", null],
  ["download", "source_export_ready", "gitlab", null],
  ["upload handoff", "archive_upload", "gitlab", null],
  ["submit", "ghec_starting", "gitlab", null],
];
const monitorBoundary: Boundary = ["monitor", "monitoring", "gitlab", importId];
let bundle: Buffer;

beforeAll(async () => {
  bundle = await makeFixtureBundle();
});
beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(() => closeStore());

function setupMigration(
  tier: SelfManagedTier,
  directory: string,
  archive: Uint8Array<ArrayBuffer>,
  interruption: Interruption,
) {
  const plan = {
    id: `contract-${tier.project}`,
    sourceProvider: "gitlab",
    sourceRepo: `fixture/subgroup/${tier.project}`,
    targetOrg: "fixture-target",
    targetRepo: "imported-project",
    targetRepoVisibility: "private",
  } as const;
  const sourceUrl = "https://gitlab.example.invalid";
  const exportPath = `/api/v4/projects/${encodeURIComponent(plan.sourceRepo)}/export`;
  const boundaries: Boundary[] = [];
  function record(operation: string) {
    const row = getDb()
      .query<
        {
          pipeline_step: PipelineStep | null;
          source_export_id: string | null;
          github_migration_id: string | null;
        },
        [string]
      >("SELECT pipeline_step, source_export_id, github_migration_id FROM migrations WHERE id = ?")
      .get(plan.id);
    if (!row) throw new Error("Missing migration checkpoint");
    boundaries.push([operation, row.pipeline_step, row.source_export_id, row.github_migration_id]);
  }

  const exportStates = ["queued", "started", "finished"];
  const source = new GitLabClient({
    baseUrl: sourceUrl,
    token: sourceToken,
    maxRetries: 0,
    fetch: async (input, init) => {
      const url = new URL(input.toString());
      const method = init?.method ?? "GET";
      if (
        url.origin !== sourceUrl ||
        new Headers(init?.headers).get("PRIVATE-TOKEN") !== sourceToken
      ) {
        throw new Error("Unexpected synthetic GitLab origin or authentication");
      }
      if (method === "GET" && url.pathname === "/api/v4/projects/42/approval_rules") {
        const approvalRules = tier.approvalRules;
        return approvalRules.status === 200
          ? Response.json(approvalRules.rules, { headers: { "X-Total": "1", "X-Next-Page": "" } })
          : new Response(null, { status: 404 });
      }
      if (method === "POST" && url.pathname === exportPath) {
        record("start export");
        if (interruption === "source-ack-lost") throw new Error("Synthetic export response lost");
        return new Response(null, { status: 202 });
      }
      if (method === "GET" && url.pathname === exportPath) {
        const state = exportStates.shift();
        if (!state) throw new Error("Unexpected repeated export poll");
        record(`poll ${state}`);
        return Response.json({ export_status: state });
      }
      if (method === "GET" && url.pathname === `${exportPath}/download`) {
        record("download");
        return new Response(archive, {
          headers: { "Content-Type": "application/gzip", "Content-Length": String(archive.length) },
        });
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
  row.requestOptions = serializeRequestOptions(plan);
  insertMigration(row);
  const executor = getRegisteredMigrationExecutor(row);
  const submissions: StartMigrationOptions[] = [];
  const monitoredIds: string[] = [];
  const uploaded: Array<{ name: string; bytes: Uint8Array<ArrayBuffer> }> = [];
  const unexpectedTargetRequests: string[] = [];
  async function refuseNetwork(input: RequestInfo | URL): Promise<Response> {
    unexpectedTargetRequests.push(input.toString());
    throw new Error("Provider network is disabled");
  }
  const globalFetch = spyOn(globalThis, "fetch").mockImplementation(refuseNetwork);

  // These callbacks observe the local orchestration boundary, not the GHEC wire contract.
  const restoreSource = __setGitLabToGhecDependenciesForTests({
    getSourceClient: () => source,
    resolveTargetAuth: () => targetAuth,
    createClients: () => {
      const target = createSingleClient(targetAuth, targetProfile.apiUrl, { fetch: refuseNetwork });
      return {
        target,
        targetGraphql: target.graphql,
        getTargetToken: async () => targetAuth.token,
      };
    },
    doesOrgExist: async () => {
      record("preflight");
      return true;
    },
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
      record("upload handoff");
      if (!(file instanceof Blob)) throw new TypeError("Expected an archive file at upload");
      uploaded.push({ name, bytes: new Uint8Array(await file.arrayBuffer()) });
      return archiveUrl;
    },
    createMigrationSource: async () => "local-source-id",
  });
  const restoreTarget = __setArchiveToGhecDependenciesForTests({
    getOrgId: async () => "local-organization-id",
    startMigration: async (_graphql, options) => {
      record("submit");
      submissions.push(options);
      if (interruption === "target-ack-lost") throw new Error("Synthetic import response lost");
      return importId;
    },
    monitor: async ({ githubMigrationId }) => {
      record("monitor");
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
    source,
    boundaries,
    submissions,
    monitoredIds,
    uploaded,
    unexpectedTargetRequests,
    run: () => executor.run({ ...plan, emit: insertEvent }),
    resume: (migration: Migration) => executor.resume(migration, insertEvent),
    [Symbol.dispose]() {
      restoreTarget();
      restoreSource();
      globalFetch.mockRestore();
    },
  };
}

for (const tier of selfManagedTiers) {
  test(`synthetic ${tier.name} exports and hands off its archive, then resumes only monitoring`, async () => {
    await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-tier-migrate-"));
    const archive = await fixtureArchive(tier, bundle);
    using migration = setupMigration(tier, directory.path, archive, "monitor-interrupted");
    const paidEvidence = await collectGitLabApprovalRuleMetric(migration.source, {
      sourceId: "42",
    });
    if (tier.name === "CE Free" || tier.name === "EE Free") {
      expect(paidEvidence).toMatchObject({
        observation: { kind: "unavailable", reason: "not-reported" },
        requiresApprovals: null,
        hasRequiredProtectedBranchRules: null,
      });
    } else {
      expect(paidEvidence).toMatchObject({
        observation: { kind: "exact", value: 1 },
        requiresApprovals: true,
        hasRequiredProtectedBranchRules: tier.name === "EE Ultimate" ? true : null,
      });
      expect(JSON.stringify(paidEvidence)).not.toContain("scan_finding");
    }

    // Leave the acknowledged checkpoint unsettled, as if the worker exited.
    const interrupted = await migration.run();
    expect(interrupted).toMatchObject({
      state: "reconciliation_required",
      githubMigrationId: importId,
    });
    recoverInterruptedMigrations(getDb());
    const [recoverable] = getRecoverableMigrations();
    if (!recoverable) throw new Error("Acknowledged import was not recoverable");
    expect(recoverable).toMatchObject({
      id: migration.row.id,
      githubMigrationId: importId,
      state: "running",
    });
    const result = await migration.resume(recoverable);
    const claim = activeMigrationRuns.claim(result.id);
    if (!claim) throw new Error("Recovered migration could not be claimed");
    createMigrationRunFinisher(() => {}).settleResult(result.id, claim.token, result);
    expect(getMigration(result.id)).toMatchObject({
      state: "succeeded",
      githubMigrationId: importId,
      targetCounts: null,
    });
    expect(migration.boundaries).toEqual([
      ...preImportBoundaries,
      monitorBoundary,
      monitorBoundary,
    ]);
    expect(migration.monitoredIds).toEqual([importId, importId]);
    expect(migration.submissions).toEqual([
      expect.objectContaining({
        sourceRepoUrl: `https://gitlab.example.invalid/fixture/subgroup/${tier.project}`,
        repoName: "imported-project",
        gitArchiveUrl: archiveUrl,
        metadataArchiveUrl: "",
        targetRepoVisibility: "private",
      }),
    ]);
    expect(migration.submissions[0]?.sourceToken).not.toBe(sourceToken);
    expect(migration.unexpectedTargetRequests).toEqual([]);

    expect(migration.uploaded).toEqual([
      { name: `GitLab_export_${migration.row.id}.tar.gz`, bytes: archive },
    ]);
    const handedOff = migration.uploaded[0];
    if (!handedOff) throw new Error("Missing uploaded archive handoff");
    const files = await new Bun.Archive(handedOff.bytes).files();
    const exportedBundle = files.get("project.bundle");
    if (!exportedBundle) throw new Error("The handed-off archive lacks the repository bundle");
    const bundlePath = join(directory.path, "handoff.bundle");
    await Bun.write(bundlePath, exportedBundle);
    git(directory.path, "clone", "--mirror", "--", bundlePath, "handoff.git");
    const repo = join(directory.path, "handoff.git");
    expect(
      git(repo, "log", "refs/heads/main", "--format=%s").toString().trim().split("\n"),
    ).toEqual(["Follow-up fixture commit", "Initial fixture commit"]);
    expect(
      git(repo, "for-each-ref", "--format=%(refname):%(subject)").toString().trim().split("\n"),
    ).toEqual([
      "refs/heads/main:Follow-up fixture commit",
      "refs/heads/review:Initial fixture commit",
      "refs/tags/v1.0:Follow-up fixture commit",
    ]);
    expect(await files.get("tree/project.json")?.json()).toMatchObject({ path: tier.project });
    expect(await files.get("tree/project/issues.ndjson")?.json()).toMatchObject({
      iid: 1,
      title: "Fixture issue",
    });
    expect(await files.get("tree/project/merge_requests.ndjson")?.json()).toMatchObject({
      iid: 2,
      source_branch: "review",
      target_branch: "main",
    });
    if (tier.name === "EE Ultimate") {
      expect(
        await files.get("tree/project/security_policy_approval_rules.ndjson")?.json(),
      ).toMatchObject({ report_type: "scan_finding" });
    }
  });

  for (const interruption of ["source-ack-lost", "target-ack-lost"] as const) {
    test(`synthetic ${tier.name} requires reconciliation after ${interruption} without replaying the write`, async () => {
      await using directory = await mkdtempDisposable(join(tmpdir(), "gitlab-tier-migrate-"));
      using migration = setupMigration(
        tier,
        directory.path,
        await fixtureArchive(tier, bundle),
        interruption,
      );
      const sourceLost = interruption === "source-ack-lost";
      const rejected = await migration.run();
      expect(rejected).toMatchObject({
        state: "reconciliation_required",
        githubMigrationId: null,
        failureReason: expect.stringContaining(
          sourceLost ? "Source export outcome" : "GHEC import outcome",
        ),
      });

      recoverInterruptedMigrations(getDb());
      expect(getRecoverableMigrations()).toEqual([]);
      const stored = getMigration(migration.row.id);
      if (!stored) throw new Error("Missing interrupted migration");
      expect(stored.state).toBe("reconciliation_required");
      expect((await migration.resume(stored)).state).toBe("reconciliation_required");
      expect(migration.boundaries).toEqual(
        sourceLost ? preImportBoundaries.slice(0, 2) : preImportBoundaries,
      );
      expect(migration.submissions).toHaveLength(sourceLost ? 0 : 1);
      expect(migration.monitoredIds).toEqual([]);
      expect(migration.unexpectedTargetRequests).toEqual([]);
    });
  }
}
