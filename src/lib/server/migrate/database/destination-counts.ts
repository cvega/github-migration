import { z } from "zod";
import type { Counts, Migration } from "$lib/migrate/types";
import { getDb, queryOne } from "$lib/server/core/db";

export function enqueueDestinationCounts(id: string, now = Date.now()) {
  getDb().run(
    `UPDATE migrations SET target_counts_due_at = ?
     WHERE id = ? AND state = 'succeeded' AND target_platform = 'ghes'
       AND target_counts IS NULL AND target_counts_due_at IS NULL AND target_counts_attempts = 0`,
    [now, id],
  );
}

export function nextDestinationCounts(now: number) {
  return queryOne(
    getDb().query(
      `SELECT id, target_counts_attempts AS attempts FROM migrations
       WHERE target_counts_due_at <= ? AND state = 'succeeded' AND target_counts IS NULL
         AND NOT EXISTS (SELECT 1 FROM destination_count_cooldowns
           WHERE api_url = migrations.target_api_url AND until_ms > ?)
       ORDER BY target_counts_due_at, id LIMIT 1`,
    ),
    z.object({ id: z.string(), attempts: z.number().int().nonnegative() }),
    now,
    now,
  );
}

export function saveDestinationCounts(migration: Migration, counts: Counts, observedAt: string) {
  getDb().run(
    `UPDATE migrations SET target_counts = ?, target_counts_observed_at = ?, target_counts_due_at = NULL
     WHERE id = ? AND started_at = ? AND completed_at = ? AND state = 'succeeded'
       AND target_profile_id = ? AND target_api_url = ? AND target_org = ? AND target_repo = ?
       AND target_counts IS NULL AND target_counts_due_at IS NOT NULL`,
    [
      JSON.stringify(counts),
      observedAt,
      migration.id,
      migration.startedAt,
      migration.completedAt,
      migration.targetProfileId,
      migration.targetApiUrl,
      migration.targetOrg,
      migration.targetRepo,
    ],
  );
}

export function deferDestinationCounts(migration: Migration, attempts: number, due: number | null) {
  getDb().run(
    `UPDATE migrations SET target_counts_due_at = ?, target_counts_attempts = ?
     WHERE id = ? AND started_at = ? AND completed_at = ? AND state = 'succeeded'
       AND target_counts_due_at IS NOT NULL AND target_counts IS NULL`,
    [due, attempts, migration.id, migration.startedAt, migration.completedAt],
  );
}

export function pauseDestinationCounts(apiUrl: string, due: number) {
  getDb().run(
    `INSERT INTO destination_count_cooldowns (api_url, until_ms) VALUES (?, ?)
     ON CONFLICT(api_url) DO UPDATE SET until_ms = MAX(until_ms, excluded.until_ms)`,
    [apiUrl, due],
  );
}
