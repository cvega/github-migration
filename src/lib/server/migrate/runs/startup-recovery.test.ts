/**
 * Startup recovery runs four ordered passes: unsupported or invalid source
 * connections stop first, then inconsistent saved destinations, then
 * contradictory route evidence, and only then the generic restart
 * classification. Each earlier pass records its own reason, which later passes
 * must not overwrite, and every pass leaves checkpoints and seed rows intact.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { CONTRADICTORY_ROUTE_EVIDENCE_REASON } from "../database/columns";
import { migrateStore } from "../database/schema";
import { recoverInterruptedMigrations } from "./startup-recovery";

const NOW_MS = Date.parse("2026-08-17T12:00:00.000Z");
const NOW = new Date(NOW_MS).toISOString();
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  migrateStore.applySchema(db);
});

afterEach(() => db.close());

function insert(id: string, columns: Record<string, string | null> = {}): void {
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

function insertImportJob(migrationId: string): void {
  db.prepare(
    `INSERT INTO ghes_import_jobs (id, migration_id, phase, created_at, updated_at)
     VALUES (?, ?, 'pending', ?, ?)`,
  ).run(`job-${migrationId}`, migrationId, NOW, NOW);
}

function stored(): Record<string, unknown> {
  const rows = db
    .query(
      `SELECT id, state, failure_reason, completed_at, github_migration_id, source_export_id,
         pipeline_step
       FROM migrations ORDER BY id`,
    )
    .all();
  return Object.fromEntries(
    rows.map((row) => {
      const { id, ...rest } = row as { id: string };
      return [id, rest];
    }),
  );
}

describe("startup recovery of unsupported source connections", () => {
  test("stops every active run on a non-canonical Bitbucket Cloud URL", () => {
    const cloud = {
      source_provider: "bitbucket-server",
      source_api_url: "https://api.bitbucket.org",
    };
    insert("cloud-queued", { ...cloud, state: "queued" });
    insert("cloud-queued-step", { ...cloud, state: "queued", pipeline_step: "preflight" });
    insert("cloud-queued-export", { ...cloud, state: "queued", source_export_id: "7" });
    insert("cloud-queued-job", { ...cloud, state: "queued" });
    insertImportJob("cloud-queued-job");
    insert("cloud-running", { ...cloud, github_migration_id: "RM_1" });
    insert("cloud-done", { ...cloud, state: "completed" });
    insert("seed-cloud", { ...cloud, state: "queued" });
    insert("canonical", { ...cloud, source_api_url: BITBUCKET_CLOUD_API_URL, state: "queued" });

    recoverInterruptedMigrations(db, NOW_MS);
    const rows = stored();

    const reason = "Unsupported Bitbucket Cloud route";
    expect(rows["cloud-queued"]).toMatchObject({
      state: "failed",
      failure_reason: reason,
      completed_at: NOW,
    });
    for (const id of ["cloud-queued-step", "cloud-queued-export", "cloud-queued-job"]) {
      expect(rows[id]).toMatchObject({ state: "reconciliation_required", failure_reason: reason });
    }
    expect(rows["cloud-queued-step"]).toMatchObject({ pipeline_step: "preflight" });
    expect(rows["cloud-queued-export"]).toMatchObject({ source_export_id: "7" });
    expect(rows["cloud-running"]).toMatchObject({
      state: "reconciliation_required",
      failure_reason: reason,
      github_migration_id: "RM_1",
    });
    expect(rows["cloud-done"]).toMatchObject({ state: "completed", failure_reason: null });
    expect(rows["seed-cloud"]).toMatchObject({ state: "queued", failure_reason: null });
    expect(rows.canonical).toMatchObject({ state: "queued", failure_reason: null });
  });

  test("stops runs whose persisted source URL matches no edition", () => {
    insert("invalid-queued", { source_api_url: "not a url", state: "queued" });
    insert("invalid-running", { source_api_url: "not a url", auth_mode: "request-pat" });
    insert("other-target", { source_api_url: "not a url", target_platform: "ghes" });
    insert("valid-queued", { state: "queued" });

    recoverInterruptedMigrations(db, NOW_MS);
    const rows = stored();

    const reason = "Persisted source API URL is invalid";
    expect(rows["invalid-queued"]).toMatchObject({ state: "failed", failure_reason: reason });
    expect(rows["invalid-running"]).toMatchObject({
      state: "reconciliation_required",
      failure_reason: reason,
    });
    expect(rows["other-target"]).toMatchObject({
      state: "reconciliation_required",
      failure_reason: reason,
    });
    expect(rows["valid-queued"]).toMatchObject({ state: "queued", failure_reason: null });
  });

  test("skips rows whose provider is unknown", () => {
    insert("future", { source_provider: "future-provider", source_api_url: "not a url" });

    recoverInterruptedMigrations(db, NOW_MS);

    expect(stored().future).toMatchObject({ state: "running", failure_reason: null });
  });
});

describe("startup recovery of contradictory route evidence", () => {
  test("quarantines contradictory rows and keeps their checkpoints", () => {
    insert("queued-with-id", { state: "queued", github_migration_id: "RM_stale" });
    insert("queued-with-step", { state: "queued", pipeline_step: "archiving" });
    insert("ghec-with-job", { github_migration_id: "RM_2" });
    insertImportJob("ghec-with-job");
    // Request auth skips the saved-destination pass, which would otherwise claim this row.
    insert("ghes-with-export", {
      auth_mode: "request-pat",
      target_platform: "ghes",
      source_export_id: "9",
      pipeline_step: "source_export",
    });
    insert("seed-contradiction", { state: "queued", github_migration_id: "RM_seed" });

    recoverInterruptedMigrations(db, NOW_MS);
    const rows = stored();

    for (const id of ["queued-with-id", "queued-with-step", "ghec-with-job", "ghes-with-export"]) {
      expect(rows[id]).toMatchObject({
        state: "reconciliation_required",
        failure_reason: CONTRADICTORY_ROUTE_EVIDENCE_REASON,
        completed_at: NOW,
      });
    }
    expect(rows["queued-with-id"]).toMatchObject({ github_migration_id: "RM_stale" });
    expect(rows["ghes-with-export"]).toMatchObject({ source_export_id: "9" });
    expect(rows["seed-contradiction"]).toMatchObject({ state: "queued", failure_reason: null });
  });
});

describe("startup recovery of interrupted runs", () => {
  test("records the restart reason and logs how many runs it stopped", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      insert("local", { auth_mode: "request-pat" });
      insert("remote", { auth_mode: "request-pat", github_migration_id: "RM_3" });
      insert("cancelling", { state: "cancelling" });
      insert("resumable", { github_migration_id: "RM_4" });
      insert("seed-local", { auth_mode: "request-pat" });

      recoverInterruptedMigrations(db, NOW_MS);
      const rows = stored();

      expect(rows.local).toMatchObject({
        state: "failed",
        failure_reason: "Server restarted during migration",
        completed_at: NOW,
      });
      for (const id of ["remote", "cancelling"]) {
        expect(rows[id]).toMatchObject({
          state: "reconciliation_required",
          failure_reason: "Server restarted with an unresolved remote migration outcome",
          completed_at: NOW,
        });
      }
      expect(rows.remote).toMatchObject({ github_migration_id: "RM_3" });
      expect(rows.resumable).toMatchObject({ state: "running", failure_reason: null });
      expect(rows["seed-local"]).toMatchObject({ state: "running", failure_reason: null });
      expect(log.mock.calls).toEqual([
        [
          "[migrate] Stopped 3 interrupted migration(s); check Failed and Needs review before restarting",
        ],
      ]);

      log.mockClear();
      recoverInterruptedMigrations(db, NOW_MS);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  test("keeps the reason of an earlier pass instead of the restart reason", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      insert("invalid", { source_api_url: "not a url", auth_mode: "request-pat" });
      insert("contradiction", { state: "queued", auth_mode: "request-pat", pipeline_step: "x" });
      insert("destination", { target_platform: "ghes", source_export_id: "9" });

      recoverInterruptedMigrations(db, NOW_MS);
      const rows = stored();

      expect(rows.invalid).toMatchObject({
        failure_reason: "Persisted source API URL is invalid",
      });
      expect(rows.contradiction).toMatchObject({
        state: "reconciliation_required",
        failure_reason: CONTRADICTORY_ROUTE_EVIDENCE_REASON,
      });
      expect(rows.destination).toMatchObject({
        state: "reconciliation_required",
        failure_reason:
          "Saved destination is inconsistent: target_platform column differs from the admitted destination",
      });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});
