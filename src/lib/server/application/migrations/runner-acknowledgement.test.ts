import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AuthUser } from "$lib/auth-user";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import {
  getNextQueuedMigration,
  hasBatchAdmissionHold,
  hasUnreconciledGhesImport,
} from "$lib/server/migrate/database/migrations";
import {
  acknowledgeGroupRunnerRelease,
  groupRunnerReview,
} from "$lib/server/migrate/database/runner-acknowledgement";
import { seedRunnerGroup } from "$lib/server/migrate/database/runner-acknowledgement.fixture";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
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
  const review = groupRunnerReview(batchId, leader, true);
  if (!review || review.acknowledged) throw new Error("Expected a released shared import");
  return review.token;
}

function acknowledgementRequest(leader: string, token: string) {
  return new Request("http://localhost", {
    method: "POST",
    body: new URLSearchParams({ leader, token }),
  });
}

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(closeStore);

test("acknowledges just the exact released group and retains original attribution and history", () => {
  const db = getDb();
  const { leader, sibling } = seedRunnerGroup(db, batchId);
  const other = seedRunnerGroup(db, batchId, 2);
  const queued = seedRunnerGroup(db, batchId, 3);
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
  expect(groupRunnerReview(batchId, leader, false)).toBeUndefined();
  expect(hasUnreconciledGhesImport()).toBe(false);
  expect(getNextQueuedMigration(false, true)).toBeNull();
  expect(acknowledgeGroupRunnerRelease(batchId, leader, token, admin)).toBe(true);
  const first = groupRunnerReview(batchId, leader, true);
  expect(first).toMatchObject({ acknowledged: true, actor: "casey", at: expect.any(String) });
  expect(groupRunnerReview(batchId, leader, false)).toEqual({ acknowledged: true });
  expect(acknowledgeGroupRunnerRelease(batchId, leader, token, secondAdmin)).toBe(true);
  expect(groupRunnerReview(batchId, leader, true)).toEqual(first);
  expect(
    db.query("SELECT runner_ack_actor FROM ghes_import_jobs WHERE migration_id = ?").get(leader),
  ).toEqual({ runner_ack_actor: admin.id });
  expect(getNextQueuedMigration(false, true)).toBeNull();
  expect(
    acknowledgeGroupRunnerRelease(batchId, other.leader, reviewToken(other.leader), admin),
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
  const { leader } = seedRunnerGroup(getDb(), batchId);
  const token = reviewToken(leader);
  getDb().run(sql);
  expect(acknowledgeGroupRunnerRelease(batchId, leader, token, admin)).toBe(false);
  expect(hasBatchAdmissionHold(batch)).toBe(true);
});

test("a changed receipt restores the batch hold without rewriting acknowledgement history", () => {
  const { leader } = seedRunnerGroup(getDb(), batchId);
  const token = reviewToken(leader);
  expect(acknowledgeGroupRunnerRelease(batchId, leader, token, admin)).toBe(true);
  getDb().run("UPDATE ghes_import_jobs SET released_at = '2026-01-01T00:00:00.000Z'");
  expect(groupRunnerReview(batchId, leader, true)).toBeUndefined();
  expect(acknowledgeGroupRunnerRelease(batchId, leader, token, admin)).toBe(false);
  expect(hasBatchAdmissionHold(batch)).toBe(true);
});

test("rejects a foreign batch, follower, and a group with an in-memory claim", () => {
  const { leader, sibling } = seedRunnerGroup(getDb(), batchId);
  const token = reviewToken(leader);
  expect(acknowledgeGroupRunnerRelease("other-batch", leader, token, admin)).toBe(false);
  expect(acknowledgeGroupRunnerRelease(batchId, sibling, token, admin)).toBe(false);
  const claim = activeMigrationRuns.claim(sibling);
  if (!claim) throw new Error("Expected a claim for the member");
  try {
    expect(acknowledgeGroupRunnerRelease(batchId, leader, token, admin)).toBe(false);
  } finally {
    activeMigrationRuns.finish(sibling, claim.token);
  }
});

test("requires an authenticated administrator and reports stale submissions at the action", async () => {
  const { leader } = seedRunnerGroup(getDb(), batchId);
  const token = reviewToken(leader);
  const submit = (locals: App.Locals, current = token) =>
    acknowledgeRunnerRelease(batchId, acknowledgementRequest(leader, current), locals);
  await expect(submit({ authEnabled: false } as App.Locals)).rejects.toMatchObject({ status: 401 });
  await expect(submit({ authEnabled: false, user: admin } as App.Locals)).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    submit({ authEnabled: true, user: { ...admin, role: "operator" } } as App.Locals),
  ).rejects.toMatchObject({ status: 403 });
  const locals = { authEnabled: true, user: admin } as App.Locals;
  await expect(submit(locals, "stale")).resolves.toMatchObject({ status: 409 });
  await expect(submit(locals)).resolves.toEqual({ acknowledged: true });
});
