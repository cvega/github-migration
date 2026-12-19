import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AuthUser } from "$lib/auth-user";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  getMigration,
  getNextQueuedMigration,
  hasBatchAdmissionHold,
  hasUnreconciledGhesImport,
} from "$lib/server/migrate/database/migrations";
import {
  acknowledgeBatchRunnerRelease,
  batchRunnerReview,
} from "$lib/server/migrate/database/runner-acknowledgement";
import { seedRunnerRelease } from "$lib/server/migrate/database/runner-acknowledgement.fixture";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { drainMigrationQueue } from "$lib/server/migrate/runs/queue";
import { batchDetail } from "./batch-detail";
import { acknowledgeRunnerRelease } from "./runner-acknowledgement";

const batchId = "runner-batch";
const batch = { id: batchId, sourceProvider: "bitbucket-server", targetPlatform: "ghes" } as const;
const admin: AuthUser = {
  id: "admin-1",
  username: "casey",
  displayName: null,
  role: "admin",
  isActive: true,
  mustChangePassword: false,
};
const secondAdmin = { ...admin, id: "admin-2", username: "pat" };

function reviewToken(leader: string) {
  const review = batchRunnerReview(batchId, leader, true);
  if (!review || review.acknowledged) throw new Error("Expected a released shared import");
  return review.token;
}

function acknowledgementRequest(leader: string, token: string) {
  return new Request("http://localhost", {
    method: "POST",
    body: new URLSearchParams({ leader, token }),
  });
}

beforeEach(() => initStore(":memory:", [authStore, migrateStore]));
afterEach(closeStore);

test("acknowledges just the exact released group and retains original attribution and history", () => {
  const db = getDb();
  const { leader, sibling } = seedRunnerRelease(db, batchId);
  const other = seedRunnerRelease(db, batchId, 2);
  const queued = seedRunnerRelease(db, batchId, 3);
  db.run("DELETE FROM ghes_import_jobs WHERE migration_id = ?", [queued.leader]);
  db.run("UPDATE migrations SET state = 'queued' WHERE id IN (?, ?)", [
    queued.leader,
    queued.sibling,
  ]);
  db.run("INSERT INTO events (migration_id, event_type, created_at) VALUES (?, 'failure', ?)", [
    leader,
    new Date().toISOString(),
  ]);
  const savedMembers = db.query("SELECT * FROM migrations WHERE id IN (?, ?) ORDER BY id");
  const savedJob =
    db.query(`SELECT id, phase, ghes_import_id, slot_attempt, runner_context, runner_binding,
    runner_release, released_at, source_was_archived, updated_at FROM ghes_import_jobs WHERE migration_id = ?`);
  const members = savedMembers.all(leader, sibling);
  const job = savedJob.get(leader);
  const events = db.query("SELECT * FROM events").all();
  const token = reviewToken(leader);
  expect(batchRunnerReview(batchId, leader, false)).toBeUndefined();
  expect(hasUnreconciledGhesImport()).toBe(false);
  expect(getNextQueuedMigration(false, true)).toBeNull();
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(true);
  const first = batchRunnerReview(batchId, leader, true);
  expect(first).toMatchObject({ acknowledged: true, actor: "casey", at: expect.any(String) });
  expect(batchRunnerReview(batchId, leader, false)).toEqual({ acknowledged: true });
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, secondAdmin)).toBe(true);
  expect(batchRunnerReview(batchId, leader, true)).toEqual(first);
  expect(
    db.query("SELECT runner_ack_actor FROM ghes_import_jobs WHERE migration_id = ?").get(leader),
  ).toEqual({ runner_ack_actor: admin.id });
  expect(getNextQueuedMigration(false, true)).toBeNull();
  expect(
    acknowledgeBatchRunnerRelease(batchId, other.leader, reviewToken(other.leader), admin),
  ).toBe(true);
  expect(getNextQueuedMigration(false, true)?.migration?.id).toBe(queued.leader);
  expect(hasBatchAdmissionHold(batch)).toBe(false);
  expect(savedMembers.all(leader, sibling)).toEqual(members);
  expect(savedJob.get(leader)).toEqual(job);
  expect(db.query("SELECT * FROM events").all()).toEqual(events);
  db.run("UPDATE migrations SET state = 'reconciliation_required' WHERE id = ?", [queued.leader]);
  db.run(
    "UPDATE migration_batch_items SET import_number = NULL, import_position = NULL WHERE migration_id = ?",
    [queued.leader],
  );
  expect(hasBatchAdmissionHold(batch)).toBe(true);
});

test.each([
  "UPDATE ghes_import_jobs SET runner_release = NULL",
  "UPDATE ghes_import_jobs SET runner_binding = NULL",
  "UPDATE ghes_import_jobs SET phase = 'auditing'",
  "UPDATE ghes_import_jobs SET ghes_import_id = 'another-guid'",
  "UPDATE ghes_import_jobs SET released_at = '2026-01-01T00:00:00.000Z'",
  "UPDATE migrations SET state = 'failed' WHERE id LIKE '%sibling'",
  "UPDATE migrations SET target_api_url = 'https://other.example/api/v3' WHERE id LIKE '%sibling'",
  "UPDATE migrations SET owner_user_id = 'foreign-user' WHERE id LIKE '%sibling'",
  "UPDATE migrations SET target_platform = 'ghec'",
  "UPDATE migration_batch_items SET import_number = 2 WHERE import_position = 1",
  "UPDATE migration_batch_items SET import_number = NULL, import_position = NULL",
])("rejects a stale card after %s", (sql) => {
  const { leader } = seedRunnerRelease(getDb(), batchId);
  const token = reviewToken(leader);
  getDb().run(sql);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(false);
  expect(hasBatchAdmissionHold(batch)).toBe(true);
});

test("a changed receipt restores the batch hold without rewriting acknowledgement history", () => {
  const { leader } = seedRunnerRelease(getDb(), batchId);
  const token = reviewToken(leader);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(true);
  getDb().run("UPDATE ghes_import_jobs SET released_at = '2026-01-01T00:00:00.000Z'");
  expect(batchRunnerReview(batchId, leader, true)).toBeUndefined();
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(false);
  expect(hasBatchAdmissionHold(batch)).toBe(true);
});

test("rejects a foreign batch, follower, and a group with an in-memory claim", () => {
  const { leader, sibling } = seedRunnerRelease(getDb(), batchId);
  const token = reviewToken(leader);
  expect(acknowledgeBatchRunnerRelease("other-batch", leader, token, admin)).toBe(false);
  expect(acknowledgeBatchRunnerRelease(batchId, sibling, token, admin)).toBe(false);
  const claim = activeMigrationRuns.claim(sibling);
  if (!claim) throw new Error("Expected a claim for the member");
  try {
    expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(false);
  } finally {
    activeMigrationRuns.finish(sibling, claim.token);
  }
});

test.each([true, false])(
  "requires an authenticated administrator for grouped=%s",
  async (grouped) => {
    const { leader } = seedRunnerRelease(getDb(), batchId, 1, grouped);
    const token = reviewToken(leader);
    const submit = (locals: App.Locals, current = token) =>
      acknowledgeRunnerRelease(batchId, acknowledgementRequest(leader, current), locals);
    await expect(submit({ authEnabled: false } as App.Locals)).rejects.toMatchObject({
      status: 401,
    });
    await expect(submit({ authEnabled: false, user: admin } as App.Locals)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      submit({ authEnabled: true, user: { ...admin, role: "operator" } } as App.Locals),
    ).rejects.toMatchObject({ status: 403 });
    const locals = { authEnabled: true, user: admin } as App.Locals;
    await expect(submit(locals, "stale")).resolves.toMatchObject({ status: 409 });
    await expect(submit(locals)).resolves.toEqual({ acknowledged: true });
  },
);

test("the batch shows the ungrouped review on its original row and hides the token without authentication", () => {
  const { leader } = seedRunnerRelease(getDb(), batchId, 1, false);
  const load = (authEnabled: boolean) =>
    batchDetail(batchId, new URLSearchParams(), { user: admin, authEnabled } as App.Locals);
  expect(load(true)).toMatchObject({
    batch: { groupRepositories: false },
    migrations: { data: [{ id: leader }] },
    runnerReviews: { [leader]: { acknowledged: false, leader, token: reviewToken(leader) } },
  });
  expect(load(true)).not.toHaveProperty("imports");
  expect(load(false)).toMatchObject({ runnerReviews: {} });
});

test("an administrator can acknowledge an operator-owned ungrouped release", () => {
  const db = getDb();
  const { leader } = seedRunnerRelease(db, batchId, 1, false);
  db.run("UPDATE migrations SET owner_user_id = ? WHERE id = ?", ["operator-1", leader]);
  const token = reviewToken(leader);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(true);
  expect(hasBatchAdmissionHold(batch)).toBe(false);
  expect(getMigration(leader)).toMatchObject({
    ownerUserId: "operator-1",
    state: "reconciliation_required",
  });
});

test("acknowledges only the exact ungrouped release and dispatches the next eligible member", () => {
  const db = getDb();
  const { leader } = seedRunnerRelease(db, batchId, 1, false);
  const other = seedRunnerRelease(db, batchId, 2, false).leader;
  const next = seedRunnerRelease(db, batchId, 3, false).leader;
  db.run("DELETE FROM ghes_import_jobs WHERE migration_id = ?", [next]);
  db.run("UPDATE migrations SET state = 'queued', completed_at = NULL WHERE id = ?", [next]);
  db.run(
    `UPDATE migrations SET request_options = json_object('targetProfileId', target_profile_id,
    'targetOrg', target_org, 'targetRepo', target_repo) WHERE id = ?`,
    [next],
  );
  const getJob = db.query(`SELECT id, phase, ghes_import_id, slot_attempt, runner_context,
    runner_binding, runner_release, source_was_archived, updated_at FROM ghes_import_jobs WHERE migration_id = ?`);
  const checkpoint = getJob.get(leader);
  const original = getMigration(leader);
  const token = reviewToken(leader);
  expect(acknowledgeBatchRunnerRelease("wrong-batch", leader, token, admin)).toBe(false);
  expect(acknowledgeBatchRunnerRelease(batchId, other, token, admin)).toBe(false);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(true);
  const review = batchRunnerReview(batchId, leader, true);
  expect(review).toMatchObject({ acknowledged: true, actor: "casey", at: expect.any(String) });
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, secondAdmin)).toBe(true);
  expect(batchRunnerReview(batchId, leader, true)).toEqual(review);
  expect(getMigration(leader)).toEqual(original);
  expect(getJob.get(leader)).toEqual(checkpoint);
  expect(getNextQueuedMigration()).toBeNull();

  // A genuine SSH hold still owns appliance capacity and blocks the batch.
  const otherToken = reviewToken(other);
  db.run("UPDATE ghes_import_jobs SET runner_binding = NULL WHERE migration_id = ?", [other]);
  expect(hasUnreconciledGhesImport()).toBe(true);
  expect(acknowledgeBatchRunnerRelease(batchId, other, otherToken, admin)).toBe(false);
  expect(hasBatchAdmissionHold(batch)).toBe(true);
  db.run("DELETE FROM migrations WHERE id = ?", [other]);
  expect(hasBatchAdmissionHold(batch)).toBe(false);

  const launched: string[] = [];
  const savedTarget = {
    GHES_TARGET_ID: process.env.GHES_TARGET_ID,
    GHES_TARGET_URL: process.env.GHES_TARGET_URL,
  };
  process.env.GHES_TARGET_ID = "enterprise";
  process.env.GHES_TARGET_URL = "https://ghes.example/api/v3";
  db.run(
    "INSERT INTO target_organizations VALUES ('enterprise','https://ghes.example/api/v3','engineering')",
  );
  activeMigrationRuns.enqueue(next, { sourceRepo: next, targetOrg: "engineering" });
  try {
    drainMigrationQueue((id) => {
      launched.push(id);
      return true;
    });
    expect(launched).toEqual([next]);
    expect(getMigration(next)?.state).toBe("pending");
    expect(getMigration(leader)).toEqual(original);
  } finally {
    activeMigrationRuns.dropQueued(next);
    for (const key of ["GHES_TARGET_ID", "GHES_TARGET_URL"] as const) {
      if (savedTarget[key] === undefined) delete process.env[key];
      else process.env[key] = savedTarget[key];
    }
  }
});

test.each([
  "UPDATE ghes_import_jobs SET runner_release = 'wrong receipt'",
  "UPDATE ghes_import_jobs SET released_at = '2026-01-01T00:00:00.000Z'",
  "UPDATE ghes_import_jobs SET runner_binding = '{}', runner_release = json_array(runner_context, '{}')",
  "UPDATE ghes_import_jobs SET runner_binding = 'bad json', runner_release = json_array(runner_context, 'bad json')",
  "UPDATE migrations SET batch_id = NULL",
  'UPDATE migrations SET request_options = \'{"targetProfileId":"other"}\'',
  "UPDATE migrations SET owner_user_id = 'other-owner'",
  "UPDATE migrations SET source_repo = upper(source_repo)",
  "UPDATE migration_batch_items SET import_number = 1, import_position = 0",
  "UPDATE ghes_batch_grouping SET enabled = 1",
  "DELETE FROM migration_batch_items",
])("rejects a stale or malformed ungrouped release after %s", (sql) => {
  const { leader } = seedRunnerRelease(getDb(), batchId, 1, false);
  const token = reviewToken(leader);
  getDb().run(sql);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(false);
});

test("changing an acknowledged singleton identity restores the batch hold", () => {
  const db = getDb();
  const { leader } = seedRunnerRelease(db, batchId, 1, false);
  const token = reviewToken(leader);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(true);
  expect(hasBatchAdmissionHold(batch)).toBe(false);
  db.run("UPDATE migrations SET owner_user_id = 'other-owner' WHERE id = ?", [leader]);
  expect(batchRunnerReview(batchId, leader, true)).toBeUndefined();
  expect(hasBatchAdmissionHold(batch)).toBe(true);
  expect(acknowledgeBatchRunnerRelease(batchId, leader, token, admin)).toBe(false);
});

test("a runner release outside a batch keeps appliance capacity free without a batch review", () => {
  const db = getDb();
  const { leader } = seedRunnerRelease(db, batchId, 1, false);
  db.run("DELETE FROM migration_batch_items WHERE migration_id = ?", [leader]);
  db.run("UPDATE migrations SET batch_id = NULL WHERE id = ?", [leader]);
  expect(hasUnreconciledGhesImport()).toBe(false);
  expect(batchRunnerReview(batchId, leader, true)).toBeUndefined();
  expect(getMigration(leader)?.state).toBe("reconciliation_required");
});
