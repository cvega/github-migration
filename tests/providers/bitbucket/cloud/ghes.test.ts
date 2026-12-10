import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigrationSourceRuntime } from "$lib/server/application/adapters/source-runtime";
import { getMigrationCapability } from "$lib/server/application/capabilities";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { cancel, recoverOrphans, restart, start } from "$lib/server/migrate/manager";
import { configureMigrationSourceRuntime } from "$lib/server/migrate/ports/source-runtime";
import { targetCountDependencies } from "$lib/server/migrate/target-counts";
import { buildCloudArchive } from "$lib/server/source/bitbucket/cloud-archive";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";

test.each(["success", "lost import reply", "public source", "public chosen"])(
  "Cloud archive through queued GHES dispatch: %s",
  async (scenario) => {
    const success = scenario === "success" || scenario === "public chosen";
    const dir = await mkdtemp(join(tmpdir(), "cloud-ghes-"));
    const settings = {

      BITBUCKET_CLOUD_SOURCE_WORKSPACE: "example",
      BITBUCKET_CLOUD_SOURCE_USERNAME: "fixture@example.invalid",
      BITBUCKET_CLOUD_SOURCE_TOKEN: "fixture",
      BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
      ARCHIVE_DIR: dir,
      GHES_TARGET_URL: "https://ghes.invalid/api/v3",
      GHES_TARGET_ID: "fixture-ghes",
      GHES_TARGET_USERNAME: "fixture",
      GHES_TARGET_TOKEN: "fixture",
      GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN FIXTURE-----",
      GHES_TARGET_SSH_HOST_KEY_SHA256: "fixture",
      GHES_TARGET_ORGS: "landing",
    };
    const prior = Object.fromEntries(
      Object.keys(settings).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, settings);
    initStore(":memory:", [migrateStore, authStore]);
    const previous = configureMigrationSourceRuntime({
      ...createMigrationSourceRuntime(),
      buildCloudArchive: (workspace, slug, signal) =>
        buildCloudArchive(workspace, slug, signal, {
          runGit: async (_program, args) => {
            execFileSync("git", ["init", "--bare", "-q", args.at(-1)!]);
          },
          fetch: async (url) =>
            Response.json(
              url.pathname.endsWith("/pullrequests")
                ? { values: [] }
                : {
                    full_name: "example/widget",
                    is_private: !scenario.startsWith("public"),
                    description: "Fixture",
                    created_on: "2020-01-01T00:00:00Z",
                    mainbranch: { name: "main" },
                  },
            ),
        }),
    });
    const ssh = GhesSshClient.prototype;
    const reply = { stdout: "", stderr: "" };
    using network = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async (input: RequestInfo | URL) => {
        if (String(input) !== "https://ghes.invalid/api/v3/repos/landing/renamed") throw new Error("Unexpected network request");
        return Response.json({ owner: { login: "landing", type: "Organization" }, name: "renamed" });
      }, { preconnect: fetch.preconnect }),
    );
    using connect = spyOn(ssh, "connect").mockResolvedValue();
    using capacity = spyOn(ssh, "availableUploadBytes").mockResolvedValue(1e9);
    using upload = spyOn(ssh, "uploadArchive").mockImplementation(
      async (path) => {
        const manifest = execFileSync(
          "tar",
          ["-xOzf", path, "./repositories_000001.json"],
          { encoding: "utf8" },
        );
        expect(JSON.parse(manifest)[0].url).toBe(
          "https://bitbucket.org/example/widget",
        );
        return "/remote/archive";
      },
    );
    using prepare = spyOn(ssh, "prepare").mockResolvedValue("fixture-guid");
    using map = spyOn(ssh, "map").mockResolvedValue(reply);
    using preparedAudit = spyOn(ssh, "mappingRecords").mockResolvedValue({
      stdout: "model_name,source_url,target_url,state\nrepository,https://bitbucket.org/example/widget,https://ghes.invalid/landing/renamed,rename\n",
      stderr: "",
    });
    using conflicts = spyOn(ssh, "conflicts").mockResolvedValue(reply);
    using submit = spyOn(ssh, "import").mockImplementation(async () => {
      if (!success) throw new Error("fixture disconnect");
      return reply;
    });
    using owner = spyOn(ssh, "repositoryAudit").mockResolvedValue({
      stdout: "model_name,source_url,target_url,state\nrepository,https://bitbucket.org/example/widget,https://ghes.invalid/landing/renamed,renamed\n",
      stderr: "",
    });
    using audit = spyOn(ssh, "auditFailures").mockResolvedValue(reply);
    using unlock = spyOn(ssh, "unlock").mockResolvedValue(reply);
    using cleanup = spyOn(ssh, "removeArchive").mockResolvedValue(reply);
    using counts = spyOn(
      targetCountDependencies,
      "getRepoCounts",
    ).mockRejectedValue(new Error("offline"));
    try {
      expect(
        getMigrationCapability("bitbucket-server", "fixture-ghes").status,
      ).toBe("ready");
      const request = {
        sourceProvider: "bitbucket-server" as const,
        sourceApiUrl: BITBUCKET_CLOUD_API_URL,
        sourceRepo: "example/widget",
        targetProfileId: "fixture-ghes",
        targetOrg: "landing",
        targetRepo: "renamed",
      };
      const first = start({ ...request, targetRepoVisibility: scenario === "public chosen" ? "public" : "private" });
      if (scenario === "public source") {
        for (let i = 0; i < 500 && getMigration(first.id)?.state !== "failed"; i++)
          await Bun.sleep(5);
        expect(getMigration(first.id)?.failureReason).toBe("example/widget is Public at the source, and GHES imports keep the source's visibility, so it would be readable on ghes.invalid before it could be made Private. Choose Public, or make it private at the source, then restart.");
        for (const command of [connect, capacity, upload, prepare, map, preparedAudit, submit, audit, unlock, cleanup, counts])
          expect(command).not.toHaveBeenCalled();
        return;
      }
      const next = start({ ...request, targetRepo: "next" });
      expect(next.state).toBe("queued");
      if (success) expect(cancel(next.id)).toBe(true);
      const expected =
        success ? "succeeded" : "reconciliation_required";
      for (let i = 0; i < 500 && getMigration(first.id)?.state !== expected; i++)
        await Bun.sleep(5);
      expect(getMigration(first.id)?.state).toBe(expected);
      const checkpoint = getGhesImportJobByMigrationId(first.id);
      expect(checkpoint).toMatchObject({
        phase: success ? "succeeded" : "importing",
        ghesImportId: "fixture-guid",
        sourceWasArchived: null,
      });
      expect(checkpoint?.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(map.mock.calls[0]?.[1]).toContain(
        "https://ghes.invalid/landing/renamed",
      );
      expect(connect).toHaveBeenCalledTimes(1);
      expect(capacity).toHaveBeenCalledTimes(1);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(preparedAudit.mock.calls).toEqual([["fixture-guid", true]]);
      expect(submit).toHaveBeenCalledTimes(1);
      if (!success) {
        expect(() => restart(first.id, {})).toThrow("reconciliation_required");
        expect(getMigration(next.id)?.state).toBe("queued");
        expect(cancel(next.id)).toBe(true);
      }
      expect(conflicts).toHaveBeenCalledTimes(1);
      const completed = success ? 1 : 0;
      for (const command of [audit, owner, unlock, cleanup, counts])
        expect(command).toHaveBeenCalledTimes(completed);
      if (success) {
        // Model shutdown just after the import acknowledgement and before the audit.
        getDb().run(
          "UPDATE ghes_import_jobs SET phase='auditing' WHERE migration_id=?",
          [first.id],
        );
        getDb().run(
          "UPDATE migrations SET state='running', completed_at=NULL WHERE id=?",
          [first.id],
        );
        recoverOrphans();
        for (let i = 0; i < 500 && getMigration(first.id)?.state !== "succeeded"; i++)
          await Bun.sleep(5);
        expect(getMigration(first.id)?.state).toBe("succeeded");
        expect(audit.mock.calls).toEqual([["fixture-guid"], ["fixture-guid"]]);
        expect(upload).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(submit).toHaveBeenCalledTimes(1);
      }
      expect(network).toHaveBeenCalledTimes(success ? 2 : 0);
    } finally {
      configureMigrationSourceRuntime(previous!);
      closeStore();
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
