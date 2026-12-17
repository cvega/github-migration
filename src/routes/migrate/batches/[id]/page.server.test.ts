import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Migration } from "$lib/migrate/types";
import { migrationDetail } from "$lib/server/application/migrations/detail";
import { authorizedGroupedMember } from "$lib/server/application/migrations/grouped-review";
import { assignGrant } from "$lib/server/application/self-service/grants";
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
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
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

function queued(id: string): Migration {
  return {
    ...migration(id),
    sourceProvider: "gitlab",
    sourceApiUrl: "https://gitlab.example/api/v4",
    targetPlatform: "ghes",
    targetProfileId: "enterprise",
    targetApiUrl: "https://ghes.example/api/v3",
    state: "queued",
  };
}

async function pageFor(id: string, role: "operator" | "admin" = "admin") {
  return load({
    params: { id },
    locals: { authEnabled: true, user: { id: role, role } },
    url: new URL(`http://localhost/migrate/batches/${id}?limit=1`),
  } as never);
}

test("shows the visible import number across pages and clears the wait when work advances", async () => {
  insertSavedMigration(queued("a"));
  insertSavedMigration(queued("b"));
  saveGroupedImportPlan("batch-one", [["b"], ["a"]]);
  const db = getDb();
  db.run("UPDATE migrations SET state='running' WHERE id='b'");
  expect((await pageFor("batch-one"))?.applianceWait).toEqual({
    reason: "active",
    importNumber: 1,
  });
  db.run("UPDATE migrations SET state='succeeded' WHERE id='b'");
  db.run("UPDATE migrations SET state='pending' WHERE id='a'");
  expect((await pageFor("batch-one"))?.applianceWait).toBeNull();
});

test("a released review stops blocking another batch only after the worker settles", async () => {
  insertSavedMigration(queued("review"));
  saveGroupedImportPlan("batch-one", [["review"]]);
  insertSavedMigration({
    ...queued("next"),
    batchId: "next-batch",
    targetApiUrl: "https://second.example/api/v3",
  });
  const db = getDb();
  db.run(
    "UPDATE migrations SET state='reconciliation_required', failure_reason='Review mappings' WHERE id='review'",
  );
  db.run(`INSERT INTO ghes_import_jobs (id,migration_id,phase,ghes_import_id,archive_path,created_at,updated_at)
    VALUES ('job','review','mapping_review','guid','/tmp/archive','now','now')`);
  const wait = async () => (await pageFor("next-batch"))?.applianceWait;
  expect(await wait()).toEqual({ reason: "unconfirmed", batchId: "batch-one" });
  const claim = activeMigrationRuns.claim("review")!;
  try {
    activeMigrationRuns.attach("review", claim.token, Promise.resolve());
    seedMappingStop("review", "guid");
    expect(await wait()).toEqual({ reason: "active", batchId: "batch-one" });
  } finally {
    activeMigrationRuns.finish("review", claim.token);
  }
  expect(await wait()).toBeNull();
  const stopped = await pageFor("batch-one");
  expect(stopped?.applianceWait).toBeNull();
  expect(stopped?.mappingReviews?.[0]?.status).toBe("Needs review");
});

test("only an exact current view grant identifies a blocker, even with a visible sibling", async () => {
  const env = {
    GHES_TARGET_ID: "enterprise",
    GHES_TARGET_URL: "https://ghes.example",
    GHES_TARGET_ORGS: "target",
    GITLAB_SOURCE_URL: "https://gitlab.example",
    GITLAB_SOURCE_GROUPS: "source,private-org",
  };
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const db = getDb();
    for (const role of ["admin", "operator"])
      db.run(
        `INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at)
        VALUES (?,?,'unused',?,'now','now')`,
        [role, role, role],
      );
    const grant = (namespace: string) =>
      assignGrant("admin", "operator", {
        sourceProvider: "gitlab",
        sourceApiUrl: queued("next").sourceApiUrl,
        namespace,
        targetProfileId: "enterprise",
        targetOrg: "target",
        canMigrate: false,
      });
    grant("source");
    insertMigration(queued("next"), false);
    insertMigration(
      {
        ...queued("private-id"),
        sourceOrg: "private-org",
        sourceRepo: "private-repo",
        batchId: "private-batch",
        state: "running",
      },
      false,
    );
    insertMigration({ ...queued("other"), batchId: "private-batch", state: "succeeded" }, false);
    const scoped = () => pageFor("batch-one", "operator");
    const hidden = await scoped();
    expect(hidden?.applianceWait).toEqual({ reason: "active" });
    expect(JSON.stringify(hidden)).not.toContain("private-");
    grant("private-org");
    expect((await scoped())?.applianceWait).toEqual({ reason: "active", batchId: "private-batch" });
    db.run(
      "DELETE FROM self_service_grants WHERE route_id IN (SELECT id FROM self_service_routes WHERE namespace='private-org')",
    );
    db.run(
      "UPDATE migrations SET state='reconciliation_required',target_api_url='https://private-host.example/api/v3' WHERE id='private-id'",
    );
    db.run(`INSERT INTO ghes_import_jobs (id,migration_id,phase,created_at,updated_at)
      VALUES ('job','private-id','importing','now','now')`);
    const revoked = await scoped();
    expect(revoked?.applianceWait).toEqual({ reason: "unconfirmed" });
    expect(JSON.stringify(revoked)).not.toContain("private-");
    grant("private-org");
    expect((await scoped())?.applianceWait).toEqual({ reason: "unconfirmed" });
    expect((await pageFor("batch-one"))?.applianceWait).toEqual({
      reason: "unconfirmed",
      batchId: "private-batch",
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test.each([false, true])(
  "local reconciliation takes precedence over external and internal appliance work (grouped=%s)",
  async (grouped) => {
    insertMigration(queued("next"), grouped);
    insertMigration(queued("stopped"), grouped);
    if (grouped) saveGroupedImportPlan("batch-one", [["stopped"], ["next"]]);
    insertMigration({ ...queued("external"), batchId: "another", state: "running" });
    const db = getDb();
    const wait = async () => (await pageFor("batch-one"))?.applianceWait;
    db.run("UPDATE migrations SET state='reconciliation_required' WHERE id='stopped'");
    expect(await wait()).toBeNull();
    db.run("UPDATE migrations SET state='succeeded' WHERE id='external'");
    db.run(`INSERT INTO ghes_import_jobs (id,migration_id,phase,ghes_import_id,archive_path,created_at,updated_at)
      VALUES ('job','stopped','importing','guid','/tmp/archive','now','now')`);
    expect(await wait()).toBeNull();
    db.run("UPDATE ghes_import_jobs SET phase='mapping_review'");
    seedMappingStop("stopped", "guid");
    db.run("UPDATE migrations SET state='running' WHERE id='external'");
    expect(await wait()).toEqual(grouped ? { reason: "active", batchId: "another" } : null);
  },
);
