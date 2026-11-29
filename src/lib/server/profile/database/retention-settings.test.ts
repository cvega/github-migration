/**
 * Characterizes how profile retention reads PROFILE_RETENTION_DAYS and
 * PROFILE_RETENTION_RUNS: blank means the default, zero disables a limit, and
 * any other unusable value silently keeps the default.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { profileStore, pruneProfileHistory } from "./schema";

const KEYS = ["PROFILE_RETENTION_DAYS", "PROFILE_RETENTION_RUNS"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const NOW = Date.parse("2026-08-10T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function storeWithTerminalRuns(ageInDays: number[]): Database {
  const db = new Database(":memory:");
  profileStore.applySchema(db);
  for (const [index, age] of ageInDays.entries()) {
    const at = new Date(NOW - age * DAY).toISOString();
    db.prepare(
      `INSERT INTO profile_runs
         (id, source_provider, source_api_url, org, state, started_at, completed_at)
       VALUES (?, 'github', 'https://api.github.com', 'acme', 'completed', ?, ?)`,
    ).run(`p${index}`, at, at);
  }
  return db;
}

function setRetention(days: string | undefined, runs: string | undefined): void {
  if (days === undefined) delete process.env.PROFILE_RETENTION_DAYS;
  else process.env.PROFILE_RETENTION_DAYS = days;
  if (runs === undefined) delete process.env.PROFILE_RETENTION_RUNS;
  else process.env.PROFILE_RETENTION_RUNS = runs;
}

test.each([
  ["unset uses 90 days", undefined, undefined, 2],
  ["blank uses 90 days", "", " ", 2],
  ["an explicit age", "150", "0", 1],
  ["zero disables both limits", "0", "0", 0],
  ["a negative age keeps the default", "-5", "0", 2],
  ["a non-numeric age keeps the default", "forever", "0", 2],
  ["a run limit keeps the newest runs", "0", "1", 2],
  ["a fractional run limit keeps the default", "0", "2.5", 0],
] as const)("profile retention: %s", (_name, days, runs, pruned) => {
  setRetention(days, runs);
  using db = storeWithTerminalRuns([200, 100, 1]);
  expect(pruneProfileHistory(db, { nowMs: NOW })).toBe(pruned);
});

test("explicit profile retention options take precedence over the environment", () => {
  setRetention("1", "1");
  using db = storeWithTerminalRuns([200, 100, 1]);
  expect(pruneProfileHistory(db, { nowMs: NOW, maxAgeDays: 0, maxRuns: 0 })).toBe(0);
  expect(pruneProfileHistory(db, { nowMs: NOW, maxAgeDays: 150, maxRuns: 0 })).toBe(1);
});
