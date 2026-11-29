/**
 * Characterizes how migration retention reads MIGRATION_RETENTION_DAYS and
 * MIGRATION_RETENTION_ROWS: blank means the default, zero disables a limit,
 * and any other unusable value silently keeps the default.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { migrateStore, pruneTerminalMigrationHistory } from "./schema";

const KEYS = ["MIGRATION_RETENTION_DAYS", "MIGRATION_RETENTION_ROWS"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const NOW = Date.parse("2026-08-10T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function storeWithTerminalMigrations(ageInDays: number[]): Database {
  const db = new Database(":memory:");
  migrateStore.applySchema(db);
  for (const [index, age] of ageInDays.entries()) {
    const completedAt = new Date(NOW - age * DAY).toISOString();
    db.prepare(
      `INSERT INTO migrations
         (id, source_api_url, source_org, source_repo, target_org, target_repo, started_at,
          state, completed_at)
       VALUES (?, 'https://api.github.com', 'acme', ?, 'acme-cloud', ?, ?, 'succeeded', ?)`,
    ).run(`m${index}`, `repo-${index}`, `repo-${index}`, completedAt, completedAt);
  }
  return db;
}

function setRetention(days: string | undefined, rows: string | undefined): void {
  if (days === undefined) delete process.env.MIGRATION_RETENTION_DAYS;
  else process.env.MIGRATION_RETENTION_DAYS = days;
  if (rows === undefined) delete process.env.MIGRATION_RETENTION_ROWS;
  else process.env.MIGRATION_RETENTION_ROWS = rows;
}

test.each([
  ["unset uses 90 days", undefined, undefined, 2],
  ["blank uses 90 days", "  ", "", 2],
  ["an explicit age", "150", "0", 1],
  ["a padded explicit age", " 150 ", "0", 1],
  ["zero disables both limits", "0", "0", 0],
  ["a negative age keeps the default", "-1", "0", 2],
  ["a fractional age keeps the default", "1.5", "0", 2],
  ["a non-numeric age keeps the default", "soon", "0", 2],
  ["a row limit keeps the newest rows", "0", "2", 1],
  ["a non-numeric row limit keeps the default", "0", "many", 0],
] as const)("migration retention: %s", (_name, days, rows, pruned) => {
  setRetention(days, rows);
  using db = storeWithTerminalMigrations([200, 100, 1]);
  expect(pruneTerminalMigrationHistory(db, { nowMs: NOW })).toBe(pruned);
});

test("explicit retention options take precedence over the environment", () => {
  setRetention("1", "1");
  using db = storeWithTerminalMigrations([200, 100, 1]);
  expect(pruneTerminalMigrationHistory(db, { nowMs: NOW, maxAgeDays: 0, maxRows: 0 })).toBe(0);
  expect(pruneTerminalMigrationHistory(db, { nowMs: NOW, maxAgeDays: 150 })).toBe(2);
});
