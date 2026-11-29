import type { Database } from "bun:sqlite";
import { z } from "zod";
import { defaultProfileTargetNames } from "$lib/profile/migration-plan";
import { getDb, queryAll, queryEach } from "$lib/server/core/db";
import { getSourceProviderAdapter, type SourceProvider } from "$lib/source-provider";

const catalogPathRow = z.object({ path: z.string() }).describe("profile catalog path");
const targetNameExceptionRow = z
  .object({ path: z.string(), target_name: z.string() })
  .describe("profile target name exception");

/** Resolve the completed catalog once, in the same transaction as settlement. */
export function saveTargetNameExceptions(
  db: Database,
  runId: string,
  provider: SourceProvider,
  org: string,
): void {
  const rows = queryEach(
    db.query(
      `SELECT name_with_owner AS path FROM profile_repos WHERE run_id = ?1
     UNION ALL
     SELECT path FROM profile_source_inventory_projects WHERE run_id = ?1
     AND NOT EXISTS (SELECT 1 FROM profile_repos WHERE run_id = ?1)`,
    ),
    catalogPathRow,
    runId,
  );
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
  const rows = queryAll(
    getDb().query(
      `SELECT path, target_name FROM profile_target_name_exceptions
     WHERE run_id = ? AND path IN (SELECT value FROM json_each(?))`,
    ),
    targetNameExceptionRow,
    runId,
    JSON.stringify(paths),
  );
  return Object.fromEntries(rows.map((row) => [row.path, row.target_name]));
}
