import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import type { GitHubTargetClients } from "$lib/server/core/github";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { getMigration } from "../database/migrations";
import { insertSavedMigration } from "../database/saved-destination.fixture";
import { migrateStore } from "../database/schema";
import { confirmRestart, recoverOrphans, restart } from "../manager";
import { activeMigrationRuns } from "../runs/active";
import { createMigrationRunFinisher } from "../runs/finish";
import { recoverInterruptedMigrations } from "../runs/startup-recovery";
import { __setArchiveToGhecDependenciesForTests } from "./archive-to-ghec";
import { __setCloudToGhecDependenciesForTests, cloudToGhec } from "./bitbucket-cloud-to-ghec";
import { createRunningMigration } from "./native-to-ghec";

const request = {
  id: "cloud",
  sourceProvider: "bitbucket-server" as const,
  sourceApiUrl: "https://api.bitbucket.org/2.0",
  sourceRepo: "workspace/widget",
  targetOrg: "cloud",
  targetRepoVisibility: "private" as const,
  emit: () => {},
};
const restores: (() => void)[] = [];
let dir = "";
let writes = 0;
let uncertain = false;
let archived = 0;
let lostAck: "archive_upload" | "ghec_starting" | null;
let uploads = 0;
let registrations = 0;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cloud-execution-"));
  writes = 0;
  lostAck = null;
  uploads = registrations = 0;
  archived = 0;
  uncertain = false;
  initStore(":memory:", [migrateStore, authStore]);
  for (const [k, v] of Object.entries({
    BITBUCKET_CLOUD_SOURCE_TOKEN: "cloud",
    BITBUCKET_CLOUD_SOURCE_USERNAME: "worker@example.invalid",
    BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
    BITBUCKET_CLOUD_SOURCE_WORKSPACE: "workspace",
    GHEC_TARGET_URL: "https://api.acme.ghe.com",
    GHEC_TARGET_ORGS: "cloud",
  })) {
    const prev = process.env[k];
    process.env[k] = v;
    restores.push(() => {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    });
  }
  const row = createRunningMigration({
    request,
    sourceProvider: request.sourceProvider,
    sourceApiUrl: request.sourceApiUrl,
    targetProfile: requireMigrationTargetProfile("ghec"),
  });
  insertSavedMigration({ ...row, authMode: "env-pat" });
  restores.push(
    __setCloudToGhecDependenciesForTests({
      resolveTargetAuth: () => ({ token: "fixture" }),
      createClients: () =>
        ({
          target: {},
          targetGraphql: async (_query: string, args: Record<string, string>) => {
            expect(args).toMatchObject({
              sourceUrl: "https://bitbucket.org",
              type: "GITHUB_ARCHIVE",
            });
            registrations++;
            if (lostAck === "ghec_starting") throw new Error("lost response");
            return { createMigrationSource: { migrationSource: { id: "source" } } };
          },
          getTargetToken: async () => "fixture",
        }) as unknown as GitHubTargetClients,
      doesOrgExist: async () => true,
      doesRepoExist: async () => false,
      getOrgDatabaseId: async () => "1",
      buildCloudArchive: async () => {
        archived++;
        const file = join(dir, "fixture");
        await Bun.write(file, "synthetic");
        return file;
      },
      uploadArchive: async (_file, _name, _org, _token, uploadsUrl) => {
        expect(uploadsUrl).toBe("https://uploads.acme.ghe.com");
        uploads++;
        if (lostAck === "archive_upload") throw new Error("lost response");
        return "gei://fixture";
      },
      monitorGhecMigration: async (_c, m, id) => {
        expect(id).toBe("import");
        return { ...m, state: "succeeded" };
      },
    }),
    __setArchiveToGhecDependenciesForTests({
      getOrgId: async () => "org",
      startMigration: async (_gql, options) => {
        expect(options).toMatchObject({
          gitArchiveUrl: "gei://fixture",
          metadataArchiveUrl: "gei://fixture",
          sourceRepoUrl: "https://bitbucket.org/workspace/widget",
          targetRepoVisibility: "private",
        });
        expect(
          getDb().query("SELECT pipeline_step FROM migrations WHERE id='cloud'").get(),
        ).toEqual({ pipeline_step: "ghec_starting" });
        writes++;
        if (uncertain) throw new Error("lost response");
        return "import";
      },
      monitor: async () => ({ phase: "SUCCEEDED", finalCounts: null }),
      getRepoCounts: async () => {
        throw new Error();
      },
    }),
  );
});
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore();
  closeStore();
  await rm(dir, { recursive: true, force: true });
});
test("start persists the remote ID and recovery monitors once without building or submitting again", async () => {
  expect((await cloudToGhec.run(request)).state).toBe("succeeded");
  const row = getMigration("cloud")!;
  expect(row.targetApiUrl).toBe("https://api.acme.ghe.com");
  expect(row.githubMigrationId).toBe("import");
  expect((await cloudToGhec.resume(row, () => {})).state).toBe("succeeded");
  process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "renamed";
  expect((await cloudToGhec.resume(row, () => {})).state).toBe("reconciliation_required");
  expect(archived).toBe(1);
  expect(writes).toBe(1);
});
test("lost submission stays quarantined across recovery", async () => {
  uncertain = true;
  expect((await cloudToGhec.run(request)).state).toBe("reconciliation_required");
  recoverInterruptedMigrations(getDb());
  expect(getMigration("cloud")?.state).toBe("reconciliation_required");
  expect(writes).toBe(1);
});

test("recovery and restart preserve an interrupted Bitbucket Cloud submission without options or an import ID", async () => {
  const db = getDb();
  db.run(
    "UPDATE migrations SET pipeline_step='ghec_starting', request_options=NULL WHERE id='cloud'",
  );
  using starts = spyOn(cloudToGhec, "run");
  using resumes = spyOn(cloudToGhec, "resume");
  using network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  recoverOrphans();
  expect(getMigration("cloud")?.state).toBe("reconciliation_required");
  expect(() => restart("cloud", { targetRepoVisibility: "private" })).toThrow();
  await Bun.sleep(0);
  expect(
    db
      .query(
        "SELECT state, pipeline_step, github_migration_id, request_options FROM migrations WHERE id='cloud'",
      )
      .get(),
  ).toEqual({
    state: "reconciliation_required",
    pipeline_step: "ghec_starting",
    github_migration_id: null,
    request_options: null,
  });
  expect(starts).not.toHaveBeenCalled();
  expect(resumes).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

test.each(["archive_upload", "ghec_starting"] as const)(
  "a lost %s acknowledgement requires review before another write",
  async (step) => {
    lostAck = step;
    const result = await cloudToGhec.run(request);
    const claim = activeMigrationRuns.claim("cloud")!;
    createMigrationRunFinisher(() => {}).settleResult("cloud", claim.token, result);
    recoverOrphans();
    expect(() => restart("cloud", { targetRepoVisibility: "private" })).toThrow(
      "reconciliation_required",
    );
    expect({ state: result.state, uploads, registrations, writes }).toEqual({
      state: "reconciliation_required",
      uploads: 1,
      registrations: step === "ghec_starting" ? 1 : 0,
      writes: 0,
    });
    expect(
      getDb().query("SELECT pipeline_step, github_migration_id FROM migrations").get(),
    ).toEqual({
      pipeline_step: step,
      github_migration_id: null,
    });
    expect(confirmRestart("cloud", "cloud/widget").state).toBe("failed");
  },
);
