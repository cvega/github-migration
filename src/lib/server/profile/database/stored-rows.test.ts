/**
 * Characterizes profile rows read back from SQLite: unknown providers, planning
 * flags extracted from stored JSON, and history removed together on retention.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { profileQueueStatus } from "./queue";
import {
  findMissingProfileProjectPaths,
  getRunRepoPlanProfiles,
  getRunRepoProfilesPage,
} from "./repos";
import {
  countProfileRuns,
  getProfileRun,
  getProfileRunRollup,
  listProfileRuns,
  listProfileRunsWithInventoryCounts,
} from "./runs";
import { profileStore, pruneProfileHistory } from "./schema";

beforeEach(() => initStore(":memory:", [profileStore]));
afterEach(closeStore);

function insertRun(id: string, provider = "github", state = "completed"): void {
  getDb()
    .prepare(
      `INSERT INTO profile_runs (id, source_provider, source_api_url, org, state, started_at, completed_at)
       VALUES (?, ?, 'https://api.github.com', 'acme', ?, ?, ?)`,
    )
    .run(id, provider, state, `2026-08-0${id.length}T00:00:00.000Z`, "2026-08-05T00:00:00.000Z");
}

function insertRepo(runId: string, name: string, signals: string, blockers = 0): void {
  getDb()
    .prepare(
      `INSERT INTO profile_repos (run_id, name_with_owner, signals, blockers, warnings, created_at)
       VALUES (?, ?, ?, ?, 1, 't')`,
    )
    .run(runId, name, signals, blockers);
}

describe("stored profile rows", () => {
  test("hides runs from unknown providers and maps known ones", () => {
    insertRun("r", "github");
    insertRun("svn", "svn");
    expect(getProfileRun("svn")).toBeNull();
    expect(getProfileRun("r")).toEqual({
      id: "r",
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      org: "acme",
      state: "completed",
      totalRepos: 0,
      profiledRepos: 0,
      blockers: 0,
      warnings: 0,
      orgRulesetCount: null,
      orgResources: {
        actionsSecrets: null,
        actionsVariables: null,
        appInstallations: null,
        codespacesSecrets: null,
        customProperties: null,
        dependabotSecrets: null,
        selfHostedRunners: null,
        teams: null,
      },
      apiCalls: 0,
      startedAt: "2026-08-01T00:00:00.000Z",
      completedAt: "2026-08-05T00:00:00.000Z",
      failureReason: null,
    });
    expect(listProfileRuns().map(({ id }) => id)).toEqual(["r"]);
    expect(countProfileRuns()).toBe(1);
    expect(listProfileRunsWithInventoryCounts()).toMatchObject([
      { id: "r", inventoryProjectCount: null },
    ]);
    expect(getProfileRunRollup("r")).toBeNull();
    expect(getProfileRunRollup("missing")).toBeNull();
  });

  test("reads planning flags only when the stored JSON holds exactly true", () => {
    insertRun("r");
    insertRepo(
      "r",
      "acme/a",
      '{"isEmpty":true,"releaseAssetScanComplete":true,"branchRuleScanComplete":true}',
    );
    insertRepo(
      "r",
      "acme/b",
      '{"isEmpty":"yes","releaseAssetScanComplete":1,"branchRuleScanComplete":true}',
      2,
    );
    insertRepo("r", "acme/c", "{}");
    expect(getRunRepoPlanProfiles("r", 10)).toEqual([
      { nameWithOwner: "acme/a", blockers: 0, warnings: 1, isEmpty: true },
      { nameWithOwner: "acme/b", blockers: 2, warnings: 1 },
      { nameWithOwner: "acme/c", blockers: 0, warnings: 1, incompleteReadinessScan: true },
    ]);
    expect(() => getRunRepoProfilesPage("r", { readiness: "blockers" })).toThrow(
      "Invalid stored repository profile signals",
    );
    expect(findMissingProfileProjectPaths("r", ["acme/a", "acme/z", "acme/z"])).toEqual(["acme/z"]);
    expect(findMissingProfileProjectPaths("missing", ["acme/a"])).toEqual(["acme/a"]);
  });

  test("reports queue counts for one provider", () => {
    getDb().run(`INSERT INTO profile_queue (provider, source_api_url, namespace, failure)
      VALUES ('github', 'https://api.github.com', 'a', NULL), ('github', 'https://api.github.com', 'b', 'denied'), ('gitlab', 'https://gitlab.com/api/v4', 'c', NULL)`);
    expect(profileQueueStatus("github")).toEqual({ pending: 1, failed: 1 });
    expect(profileQueueStatus("bitbucket-server")).toEqual({ pending: 0, failed: 0 });
  });

  test("removes a pruned run with its repositories and inventory", () => {
    insertRun("old");
    insertRun("keep", "github", "running");
    insertRepo("old", "acme/a", "{}");
    getDb().run(`INSERT INTO profile_source_inventories (run_id, project_count, summary, fetched_at)
      VALUES ('old', '{}', '{}', 't')`);
    const nowMs = Date.parse("2026-08-10T00:00:00.000Z");
    expect(pruneProfileHistory(getDb(), { nowMs, maxAgeDays: 0, maxRuns: 0 })).toBe(0);
    expect(pruneProfileHistory(getDb(), { nowMs, maxAgeDays: 0, maxRuns: 1 })).toBe(0);
    expect(pruneProfileHistory(getDb(), { nowMs, maxAgeDays: 1, maxRuns: 0 })).toBe(1);
    expect(getDb().query("SELECT id FROM profile_runs").all()).toEqual([{ id: "keep" }]);
    expect(getDb().query("SELECT count(*) AS n FROM profile_repos").get()).toEqual({ n: 0 });
    expect(getDb().query("SELECT count(*) AS n FROM profile_source_inventories").get()).toEqual({
      n: 0,
    });
  });
});
