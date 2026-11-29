import type { Database } from "bun:sqlite";

export interface RetentionOptions {
  nowMs?: number;
  maxAgeDays?: number;
  maxCount?: number;
}

export interface RetentionWindow {
  maxAgeDays: number;
  maxCount: number;
  /** Retained rows older than this ISO timestamp exceed the age limit. */
  cutoff: string;
}

/**
 * Resolve the age and count limits for one history table. Configured defaults
 * are read only when the caller does not supply a limit. Zero disables a
 * limit, so null means neither limit applies and nothing may be pruned.
 */
export function retentionWindow(
  options: RetentionOptions,
  defaults: { maxAgeDays: () => number; maxCount: () => number },
): RetentionWindow | null {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeDays = options.maxAgeDays ?? defaults.maxAgeDays();
  const maxCount = options.maxCount ?? defaults.maxCount();
  if (maxAgeDays === 0 && maxCount === 0) return null;
  const cutoff = new Date(nowMs - maxAgeDays * 24 * 60 * 60_000).toISOString();
  return { maxAgeDays, maxCount, cutoff };
}

/**
 * Run each delete for one retained record before moving to the next, so
 * children are removed before their parent row. The caller owns the
 * transaction, because each domain holds its writer lock for a different span.
 */
export function deleteRetainedRecords(
  db: Database,
  ids: readonly string[],
  deletes: readonly string[],
): void {
  const statements = deletes.map((sql) => db.prepare(sql));
  for (const id of ids) {
    for (const statement of statements) statement.run(id);
  }
}
