import type { Database } from "bun:sqlite";
import { defaultProfileTargetNames } from "$lib/profile/migration-plan";
import { getDb } from "$lib/server/core/db";
import { getSourceProviderAdapter, type SourceProvider } from "$lib/source-provider";

/** Resolve the completed catalog once, in the same transaction as settlement. */
export function saveTargetNameExceptions(
  db: Database,
  runId: string,
  provider: SourceProvider,
  org: string,
): void {
  const rows = db
    .query<{ path: string }, [string]>(
      `SELECT name_with_owner AS path FROM profile_repos WHERE run_id = ?1
     UNION ALL
     SELECT path FROM profile_source_inventory_projects WHERE run_id = ?1
     AND NOT EXISTS (SELECT 1 FROM profile_repos WHERE run_id = ?1)`,
    )
    .iterate(runId);
  function* paths() {
    for (const row of rows) yield row.path;
  }
  const defaults = defaultProfileTargetNames(provider, org, paths());
  const adapter = getSourceProviderAdapter(provider);
  const insert = db.prepare(
    "INSERT INTO profile_target_name_exceptions (run_id, path, target_name) VALUES (?, ?, ?)",
  );
  for (const [path, name] of defaults) {
    if (adapter.projectName(path) !== name) insert.run(runId, path, name);
  }
}

export function targetNameExceptionsFor(
  runId: string,
  repos: { nameWithOwner: string }[],
): Record<string, string> {
  const paths = repos.map((repo) => repo.nameWithOwner);
  const rows = getDb()
    .query<{ path: string; target_name: string }, [string, string]>(
      `SELECT path, target_name FROM profile_target_name_exceptions
     WHERE run_id = ? AND path IN (SELECT value FROM json_each(?))`,
    )
    .all(runId, JSON.stringify(paths));
  return Object.fromEntries(rows.map((row) => [row.path, row.target_name]));
}
