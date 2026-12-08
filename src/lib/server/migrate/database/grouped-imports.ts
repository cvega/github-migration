import { z } from "zod";
import { countRow, getDb, queryAll } from "$lib/server/core/db";
import { supportsGroupedImports } from "$lib/source-provider";
import { getMigration } from "./migrations";

// Admission supplies the ordered migration IDs from the packed, admitted batch.
// Publish all membership together, before any member can leave the queue.
export function saveGroupedImportPlan(batchId: string, groups: readonly (readonly string[])[]) {
  const db = getDb();
  db.transaction(() => {
    const scopes = queryAll(
      db.query(`SELECT count(*) AS count FROM migrations WHERE batch_id = ? GROUP BY owner_user_id, source_provider, source_api_url,
      target_profile_id, target_platform, target_api_url, target_org LIMIT 2`),
      countRow,
      batchId,
    );
    const ids = groups.flat();
    const first = ids[0] ? getMigration(ids[0]) : null;
    if (
      !first ||
      !supportsGroupedImports(first.sourceProvider, first.targetPlatform, first.sourceApiUrl) ||
      scopes.length !== 1 ||
      ids.length !== scopes[0]?.count ||
      groups.some((group) => group.length === 0)
    )
      throw new Error("Shared import plan does not match the admitted batch");
    const assign = db.query(`UPDATE migration_batch_items SET import_number = ?, import_position = ?
      WHERE batch_id = ? AND migration_id = ? AND import_number IS NULL
      AND migration_id IN (SELECT id FROM migrations WHERE state = 'queued' AND batch_id = ?)
      AND EXISTS (SELECT 1 FROM ghes_batch_grouping WHERE id = ? AND enabled = 1)`);
    for (const [index, members] of groups.entries()) {
      for (const [position, id] of members.entries()) {
        if (assign.run(index + 1, position, batchId, id, batchId, batchId).changes !== 1)
          throw new Error("Shared import member is unavailable");
      }
    }
  }).immediate();
}

export function isGroupedImportMember(id: string): boolean {
  return !!getDb()
    .query(
      "SELECT 1 FROM migration_batch_items WHERE migration_id = ? AND import_number IS NOT NULL",
    )
    .get(id);
}

export function groupedImportMembers(memberId: string): string[] {
  return queryAll(
    getDb().query(`SELECT migration_id FROM migration_batch_items WHERE
    (batch_id, import_number) = (SELECT batch_id, import_number FROM migration_batch_items WHERE migration_id = ?)
    ORDER BY import_position`),
    z.object({ migration_id: z.string() }).describe("shared import member"),
    memberId,
  ).map((row) => row.migration_id);
}
