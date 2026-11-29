/**
 * Startup recovery reads each persisted row on its own. A row whose saved options
 * or source URL are not text is failed or quarantined like any other unreadable
 * destination, keeping its options, remote IDs and checkpoints, while valid rows
 * recover normally and the store still opens.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { migrateStore } from "./schema";

const BYTES = new Uint8Array([123, 125]);
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  migrateStore.applySchema(db);
});

afterEach(() => db.close());

function insert(id: string, columns: Record<string, string | number | Uint8Array | null>): void {
  const values = {
    id,
    source_provider: "github",
    source_api_url: "https://api.github.com",
    target_profile_id: "ghec",
    target_platform: "ghec",
    target_api_url: "https://api.github.com",
    source_org: "acme",
    source_repo: id,
    target_org: "acme-cloud",
    target_repo: id,
    state: "running",
    auth_mode: "env-pat",
    started_at: "2026-08-17T11:00:00.000Z",
    request_options: JSON.stringify({
      targetProfileId: "ghec",
      targetOrg: "acme-cloud",
      targetRepo: id,
    }),
    ...columns,
  };
  const names = Object.keys(values);
  db.prepare(
    `INSERT INTO migrations (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...Object.values(values));
}

function stored() {
  return db
    .query(
      `SELECT id, state, failure_reason, github_migration_id, pipeline_step, request_options
       FROM migrations ORDER BY id`,
    )
    .all();
}

test("isolates rows with unreadable saved options or source URLs", () => {
  insert("blob-queued", { state: "queued", request_options: BYTES });
  insert("blob-started", {
    request_options: BYTES,
    github_migration_id: "RM_blob",
    pipeline_step: "start_migration",
  });
  insert("url-queued", { state: "queued", source_api_url: BYTES });
  insert("valid-started", { github_migration_id: "RM_valid", pipeline_step: "start_migration" });
  insert("valid-queued", { state: "queued" });

  expect(() => migrateStore.onInit?.(db)).not.toThrow();

  const invalidOptions = "Saved destination is inconsistent: requestOptions is invalid";
  expect(stored()).toEqual([
    {
      id: "blob-queued",
      state: "failed",
      failure_reason: invalidOptions,
      github_migration_id: null,
      pipeline_step: null,
      request_options: BYTES,
    },
    {
      id: "blob-started",
      state: "reconciliation_required",
      failure_reason: invalidOptions,
      github_migration_id: "RM_blob",
      pipeline_step: "start_migration",
      request_options: BYTES,
    },
    {
      id: "url-queued",
      state: "failed",
      failure_reason: "Persisted source API URL is invalid",
      github_migration_id: null,
      pipeline_step: null,
      request_options: JSON.stringify({
        targetProfileId: "ghec",
        targetOrg: "acme-cloud",
        targetRepo: "url-queued",
      }),
    },
    {
      id: "valid-queued",
      state: "queued",
      failure_reason: null,
      github_migration_id: null,
      pipeline_step: null,
      request_options: JSON.stringify({
        targetProfileId: "ghec",
        targetOrg: "acme-cloud",
        targetRepo: "valid-queued",
      }),
    },
    {
      id: "valid-started",
      state: "running",
      failure_reason: null,
      github_migration_id: "RM_valid",
      pipeline_step: "start_migration",
      request_options: JSON.stringify({
        targetProfileId: "ghec",
        targetOrg: "acme-cloud",
        targetRepo: "valid-started",
      }),
    },
  ]);
});

test("reports an unreadable destination column as differing from the admitted target", () => {
  insert("blob-org", { state: "queued", target_org: BYTES });
  insert("blob-repo", { state: "queued", target_repo: BYTES, source_repo: BYTES });
  migrateStore.onInit?.(db);
  expect(db.query("SELECT id, state, failure_reason FROM migrations ORDER BY id").all()).toEqual([
    {
      id: "blob-org",
      state: "failed",
      failure_reason:
        "Saved destination is inconsistent: target_org column differs from the admitted destination",
    },
    {
      id: "blob-repo",
      state: "failed",
      failure_reason:
        "Saved destination is inconsistent: target_repo column differs from the admitted destination",
    },
  ]);
});
