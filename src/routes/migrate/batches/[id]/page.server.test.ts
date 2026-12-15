import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { migrationDetail } from "$lib/server/application/migrations/detail";
import { authorizedGroupedMember } from "$lib/server/application/migrations/grouped-review";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { saveGroupedImportPlan } from "$lib/server/migrate/database/grouped-imports";
import { saveApprovedMapping } from "$lib/server/migrate/database/identity-mappings.fixture";
import { insertGhesImportJob } from "$lib/server/migrate/database/import-jobs";
import { insertMigration } from "$lib/server/migrate/database/migrations";
import {
  insertSavedMigration,
  seedMappingStop,
} from "$lib/server/migrate/database/saved-destination.fixture";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { drainQueue } from "$lib/server/migrate/manager";
import { setGroupedMemberPolicy } from "$lib/server/migrate/runs/queue";
import { actions, load } from "./+page.server";

function migration(id: string): Migration {
  return {
    id,
    batchId: "batch-one",
    githubMigrationId: null,
    sourceProvider: "github",
    sourceApiUrl: "https://api.github.com",
    targetProfileId: "ghec",
    targetPlatform: "ghec",
    targetApiUrl: "https://api.github.com",
    sourceOrg: "source",
    sourceRepo: id,
    targetOrg: "target",
    targetRepo: id,
    state: "succeeded",
    failureReason: null,
    migrationLogUrl: null,
    warningsCount: 0,
    sourceCounts: null,
    targetCounts: null,
    sourceSizeKb: null,
    startedAt: "2026-08-07T12:00:00.000Z",
    completedAt: "2026-08-07T12:01:00.000Z",
    elapsedSeconds: 60,
    authMode: "env-pat",
    requestOptions: "{}",
  };
}

beforeEach(() => initStore(":memory:", [migrateStore, authStore]));
afterEach(closeStore);

describe("batch detail loader", () => {
  test("loads a bounded page and restart capability through the manager", async () => {
    insertMigration({ ...migration("one"), state: "failed" });
    insertMigration({
      ...migration("two"),
      state: "cancelled",
      sourceProvider: "gitlab",
      targetPlatform: "ghes",
    });
    // GitHub sources have no GHES route, so this one is not restartable.
    insertMigration({ ...migration("three"), state: "failed", targetPlatform: "ghes" });
    const result = await load({
      params: { id: "batch-one" },
      url: new URL("http://localhost/migrate/batches/batch-one?page=0&limit=500"),
    } as never);
    if (!result) throw new Error("Expected batch page data");

    expect(result.batch.totalCount).toBe(3);
    expect(result.migrations.page).toBe(1);
    expect(result.migrations.limit).toBe(100);
    expect(result.restartableCount).toBe(2);
    expect(result.sourceProvider).toBeNull();
  });

  test("returns 404 for a missing batch", () => {
    try {
      load({
        params: { id: "missing" },
        url: new URL("http://localhost/migrate/batches/missing"),
      } as never);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        status: 404,
        body: { message: "Batch not found" },
      });
    }
  });
});

test.each([true, false])(
  "mapping review checks every repository at POST and at claim (local=%s)",
  async (local) => {
    const env = {
      GHES_TARGET_ID: "enterprise",
      GHES_TARGET_URL: "https://ghes.example",
      GHES_TARGET_ORGS: "target",
      GHES_TARGET_USERNAME: "fixture",
      GHES_TARGET_TOKEN: "fixture",
      GHES_TARGET_SSH_PRIVATE_KEY:
        "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----",
      GHES_TARGET_SSH_HOST_KEY_SHA256: "fixture",
      GITLAB_SOURCE_URL: "https://gitlab.example",
      GITLAB_SOURCE_GROUPS: "source",
      GITLAB_SOURCE_USERNAME: "fixture",
      GITLAB_SOURCE_TOKEN: "fixture",
      EXPORTER_ARCHIVE_VOLUME: "archives",
      ARCHIVE_DIR: "/tmp/archives",
      GITLAB_EXPORTER_IMAGE: "fixture",
    };
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const locals = { authEnabled: true, user: { id: "admin", role: "admin" } };
    const url = new URL("http://localhost/migrate/batches/batch-one");
    const params = { id: "batch-one" };
    const previous = setGroupedMemberPolicy(authorizedGroupedMember);
    const post = (who = locals, id = params.id) =>
      actions.continueImport!({
        locals: who,
        params: { id },
        request: new Request(url, { method: "POST", body: new URLSearchParams({ member: "one" }) }),
      } as never);
    try {
      for (const id of ["one", "two"])
        insertSavedMigration({
          ...migration(id),
          sourceProvider: "gitlab",
          sourceApiUrl: "https://gitlab.example/api/v4",
          targetPlatform: "ghes",
          targetProfileId: "enterprise",
          targetApiUrl: "https://ghes.example/api/v3",
          state: "queued",
        });
      saveGroupedImportPlan(params.id, [["one", "two"]]);
      insertGhesImportJob({
        id: "job",
        migrationId: "one",
        phase: "mapping_review",
        ghesImportId: "guid",
        archivePath: "/tmp/archive",
        archiveSha256: "sha",
        sourceWasArchived: false,
        exporterJobId: "export",
        failureReason: null,
        createdAt: "now",
        updatedAt: "now",
      });
      getDb().run(
        "UPDATE migrations SET state='reconciliation_required', failure_reason='Map them, then continue the import.'",
      );
      if (!local) seedMappingStop("one", "guid");
      if (local) {
        const key = JSON.stringify(["https://gitlab.example/api/v4", "jsmith"]);
        getDb().run("UPDATE migrations SET pipeline_step='source_export' WHERE id='one'");
        getDb().run(
          "UPDATE ghes_import_jobs SET phase='archive_review',source_was_archived=NULL,ghes_import_id=NULL,review_identities=? WHERE id='job'",
          [JSON.stringify([{ kind: "user", key }])],
        );
        const card = (await load({ locals, params, url } as never))?.mappingReviews?.[0];
        expect(card).toMatchObject({
          steps: { Upload: "Pending", Check: "Needs review" },
          mappingReview: {
            reviewLabel: "Review 1 person",
            continueMember: null,
            message: expect.stringContaining("jsmith"),
          },
        });
        expect(await post()).toMatchObject({ status: 409 });
        saveApprovedMapping({
          targetApiUrl: "https://ghes.example/api/v3",
          targetOrg: "target",
          sourceKind: "ghe-migrator:gitlab",
          sourceIdentity: key,
          targetLogin: "approved",
        });
      }
      const data = await load({ locals, params, url } as never);
      expect(data?.mappingReviews?.[0]).toMatchObject({
        status: "Needs review",
        sizeKb: null,
        mappingReview: { continueMember: "one" },
      });
      expect(data?.mappingReviews?.[0]?.repositories).toMatchObject([
        { migrationId: "one" },
        { migrationId: "two" },
      ]);
      await expect(
        post({ ...locals, user: { id: "operator", role: "operator" } }),
      ).rejects.toMatchObject({ status: 403 });
      getDb().run("UPDATE migrations SET owner_user_id='revoked-owner'");
      expect(await post()).toMatchObject({ status: 409 });
      getDb().run("UPDATE migrations SET owner_user_id=NULL");
      await expect(post(locals, "another-batch")).rejects.toMatchObject({ status: 404 });
      getDb().run("UPDATE migrations SET target_repo='changed' WHERE id='two'");
      expect(await post()).toMatchObject({ status: 409 });
      getDb().run("UPDATE migrations SET target_repo='two' WHERE id='two'");
      insertSavedMigration({
        ...migration("busy"),
        batchId: null,
        targetPlatform: "ghes",
        state: "running",
      });
      expect(await post()).toEqual({ queued: true });
      expect(await post()).toMatchObject({ status: 409 });
      getDb().run("UPDATE migrations SET source_org='unassigned' WHERE id='two'");
      getDb().run("DELETE FROM migrations WHERE id='busy'");
      drainQueue();
      await Bun.sleep(0);
      for (const id of ["one", "two"])
        expect(migrationDetail(id, locals as App.Locals).migration.state).toBe(
          "reconciliation_required",
        );
    } finally {
      setGroupedMemberPolicy(previous);
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
);

test("projects administrator archive failures and withholds restart for unknown outcomes", async () => {
  const locals = { authEnabled: true, user: { id: "admin", role: "admin" } };
  const params = { id: "batch-one" };
  const url = new URL("http://localhost/migrate/batches/batch-one?limit=1");
  for (const id of ["one", "two", "three", "four"]) {
    insertSavedMigration({
      ...migration(id),
      sourceProvider: "bitbucket-server",
      sourceApiUrl: "https://bb.example/rest/api/1.0",
      targetPlatform: "ghes",
      targetProfileId: "enterprise",
      targetApiUrl: "https://ghes.example/api/v3",
      state: "queued",
    });
  }
  saveGroupedImportPlan(params.id, [["one", "two"], ["three"], ["four"]]);
  for (const [member, guid] of [
    ["one", null],
    ["three", "unknown-guid"],
  ] as const) {
    insertGhesImportJob({
      id: `job-${member}`,
      migrationId: member,
      phase: "failed",
      ghesImportId: guid,
      archivePath: "/tmp/nonpublic-archive",
      archiveSha256: "sha",
      sourceWasArchived: false,
      exporterJobId: "export",
      failureReason: "Archive check failed.",
      createdAt: "now",
      updatedAt: "now",
    });
  }
  getDb().run("UPDATE migrations SET state = 'failed' WHERE id != 'four'");
  getDb().run("UPDATE migration_batch_items SET archive_missing = 0 WHERE migration_id = 'one'");
  getDb().run(`UPDATE migration_batch_items SET archive_missing = 1,
    archive_problem = 'Missing in archive' WHERE migration_id = 'two'`);
  const data = await load({ locals, params, url } as never);
  expect(data?.imports).toMatchObject([
    {
      number: 1,
      steps: { Export: "Complete", Check: "Failed", Upload: "Pending" },
      repositories: [
        { migrationId: "one", status: "In export" },
        { migrationId: "two", status: "Missing from export", failureMessage: "Missing in archive" },
      ],
      actions: { member: "one", canRestart: true, canCancel: false },
    },
    {
      number: 2,
      status: "Needs an administrator",
      failureMessage: expect.stringContaining("manual verification"),
      actions: { canRestart: false, canCancel: false },
    },
    { number: 3, status: "Waiting", actions: { canRestart: false, canCancel: true } },
  ]);
  const outstanding =
    "1 team grants from the source weren't applied on ghes.example: readers on group/three (pull). Add them on GHES, then mark this resolved.";
  getDb().run(
    "UPDATE ghes_import_jobs SET phase='restoring_grants', failure_reason=? WHERE migration_id='three'",
    [outstanding],
  );
  const review = await load({ locals, params, url } as never);
  expect(review?.imports?.[1]).toMatchObject({
    status: "Needs an administrator",
    failureMessage: outstanding,
    actions: { canRestart: false },
  });
  expect(JSON.stringify(data?.imports)).not.toContain("nonpublic-archive");
  expect(JSON.stringify(data?.imports)).not.toContain("unknown-guid");
  expect(() => load({ locals: { authEnabled: true }, params, url } as never)).toThrow(
    expect.objectContaining({ status: 401 }),
  );

  getDb().run("UPDATE migration_batch_items SET import_position = NULL WHERE migration_id = 'two'");
  url.searchParams.set("limit", "10");
  const after = await load({ locals, params, url } as never);
  expect(after?.migrations.data).toContainEqual(
    expect.objectContaining({ id: "two", state: "failed" }),
  );
  expect(migrationDetail("one", locals as App.Locals)).toMatchObject({
    groupedRepositoryCount: 1,
    canRestart: false,
  });
  expect(after?.imports?.[0]?.repositories).toMatchObject([{ migrationId: "one" }]);
  expect(after?.imports?.[0]?.repositories).toHaveLength(1);
});
