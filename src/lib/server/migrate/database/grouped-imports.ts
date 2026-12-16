import { z } from "zod";
import type { Migration } from "$lib/migrate/types";
import { countRow, getDb, queryAll, queryOne } from "$lib/server/core/db";
import { supportsGroupedImports } from "$lib/source-provider";
import { bindArchiveEvidence } from "../ghes/archive-approvals";
import {
  type ArchivedIdentity,
  archivedIdentity,
  missingArchiveDecisions,
} from "../ghes/archive-identities";
import { GROUP_MAPPING_CHECKPOINT_SQL } from "./columns";
import { getMigration, hasContradictoryRouteEvidence } from "./migrations";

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

// Bind each owned job to its ordered import independently of the mutable queue index.
// A deleted index row must never turn an owned shared import into a standalone run.
export function ownedImportDigest(members: Migration[]) {
  const identities = members.map((m) => [
    m.id,
    m.batchId,
    m.ownerUserId,
    m.sourceProvider,
    m.sourceApiUrl,
    m.sourceOrg,
    m.sourceRepo,
    m.targetProfileId,
    m.targetPlatform,
    m.targetApiUrl,
    m.targetOrg,
    m.targetRepo,
    m.requestOptions,
  ]);
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(identities)).digest("hex");
}

export function bindOwnedImport(members: Migration[]) {
  const digest = ownedImportDigest(members);
  const set = getDb().query("UPDATE migrations SET owned_import_digest = ? WHERE id = ?");
  for (const member of members) set.run(digest, member.id);
}

export function hasAdmittedImportMembership(members: Migration[]) {
  const digest = members[0]?.ownerUserId ? ownedImportDigest(members) : null;
  const matches = getDb().query(
    `SELECT 1 FROM migrations m JOIN migration_batch_items item
       ON item.migration_id = m.id AND item.batch_id = m.batch_id
       AND m.source_org = item.source_org AND m.source_repo = item.source_repo AND m.target_repo = item.target_repo
       WHERE m.id = ? AND m.owned_import_digest IS ?`,
  );
  return members.every((member) => matches.get(member.id, digest));
}

export function isGroupedImportMember(id: string): boolean {
  return !!getDb()
    .query(
      `SELECT 1 FROM migration_batch_items WHERE migration_id = ?1 AND import_number IS NOT NULL
       UNION ALL SELECT 1 FROM migrations WHERE id = ?1 AND owned_import_digest IS NOT NULL`,
    )
    .get(id);
}

export function groupedImportMembers(memberId: string): string[] {
  return queryAll(
    getDb().query(`SELECT migration_id FROM migration_batch_items WHERE
    (batch_id, import_number) = (SELECT batch_id, import_number FROM migration_batch_items WHERE migration_id = ?)
    AND import_position IS NOT NULL ORDER BY import_position`),
    z.object({ migration_id: z.string() }).describe("shared import member"),
    memberId,
  ).map((row) => row.migration_id);
}

// Pause every member at the same completed check, before upload or after prepare.
export function pauseGroupedMapping(
  leader: string,
  guid: string | null,
  reason: string,
  identities?: ArchivedIdentity[],
  standalone = false,
  sha?: string,
) {
  const db = getDb();
  db.transaction(() => {
    const ids =
      standalone && !isGroupedImportMember(leader) ? [leader] : groupedImportMembers(leader);
    const changed = db
      .query(`UPDATE ghes_import_jobs SET phase = ?, review_identities = ?, failure_reason = ?, updated_at = ?
      WHERE migration_id = ? AND ghes_import_id IS ? AND ((? IS NULL AND phase IN ('archive_ready','archive_review'))
      OR (? IS NOT NULL AND phase IN ('preparing','mapping','mapping_review')))`)
      .run(
        guid ? "mapping_review" : "archive_review",
        identities ? JSON.stringify(identities) : null,
        reason,
        new Date().toISOString(),
        leader,
        guid,
        guid,
        guid,
      );
    if (ids[0] !== leader || changed.changes !== 1)
      throw new Error("Shared mapping checkpoint changed");
    if (sha) {
      const membership = ownedImportDigest(ids.map((id) => getMigration(id)!));
      bindArchiveEvidence(leader, sha, membership, identities);
    }
    const pause =
      db.query(`UPDATE migrations SET state = 'reconciliation_required', failure_reason = ?, completed_at = ?
      WHERE id = ? AND state IN ('pending','running')`);
    const now = new Date().toISOString();
    for (const id of ids) {
      if (pause.run(reason, now, id).changes !== 1) throw new Error("Shared import member changed");
    }
  }).immediate();
}

export function hasGroupedMappingCheckpoint(leader: string): boolean {
  return (
    !hasContradictoryRouteEvidence(leader) &&
    !!getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND ${GROUP_MAPPING_CHECKPOINT_SQL}`)
      .get(leader)
  );
}

export function localReviewDecisions(migration: Migration) {
  const row = queryOne(
    getDb().query(
      "SELECT review_identities FROM ghes_import_jobs WHERE migration_id = ? AND phase = 'archive_review'",
    ),
    z.object({ review_identities: z.string() }).describe("archived identity review"),
    migration.id,
  );
  if (!row) return null;
  const identities = archivedIdentity.array().parse(JSON.parse(row.review_identities));
  return missingArchiveDecisions(migration, identities);
}

// Only a stopped identity check with saved, complete evidence can be continued by its owner.
export function savedReviewStatus(leader: Migration) {
  const row = queryOne(
    getDb().query(`SELECT review_identities FROM ghes_import_jobs job JOIN migrations m ON m.id=job.migration_id
      WHERE m.id=? AND job.phase IN ('archive_review','mapping_review') AND json_valid(job.review_identities)
      AND job.source_was_archived IS NULL AND (m.pipeline_step IS NULL OR m.pipeline_step='source_export')`),
    z.object({ review_identities: z.string() }).describe("owned import review evidence"),
    leader.id,
  );
  if (!row || !hasGroupedMappingCheckpoint(leader.id)) return null;
  const identities = archivedIdentity
    .array()
    .nonempty()
    .safeParse(JSON.parse(row.review_identities));
  if (!identities.success || identities.data.some((identity) => !identity.key)) return null;
  return missingArchiveDecisions(leader, identities.data).length ? "awaiting_decisions" : "ready";
}

export function batchMappingReviews(batchId: string) {
  return queryAll(
    getDb().query(`SELECT import_number AS number, migration_id AS leader FROM migration_batch_items
      JOIN migrations ON migrations.id = migration_id WHERE migration_batch_items.batch_id = ?
      AND import_position = 0 AND state = 'reconciliation_required' AND ${GROUP_MAPPING_CHECKPOINT_SQL}
      ORDER BY import_number`),
    z.object({ number: z.number(), leader: z.string() }).describe("shared mapping review"),
    batchId,
  );
}

export function groupedArchiveFailures(memberId: string) {
  return queryAll(
    getDb().query(`SELECT migration_id AS id, archive_missing AS missing, archive_problem AS problem
      FROM migration_batch_items WHERE (batch_id, import_number) =
      (SELECT batch_id, import_number FROM migration_batch_items WHERE migration_id = ?)
      AND archive_missing IS NOT NULL ORDER BY import_position`),
    z
      .object({
        id: z.string(),
        missing: z.union([z.literal(0), z.literal(1)]).transform(Boolean),
        problem: z.string().nullable(),
      })
      .describe("shared archive check result"),
    memberId,
  );
}

/** Only a completed pre-upload check proves the prior export can be replaced.
 * Keep its job for source-lock attribution and exporter cleanup on the fresh attempt. */
const CHECKED_EXPORT = `FROM migration_batch_items item JOIN ghes_import_jobs job USING (migration_id)
  JOIN migrations m ON m.id = item.migration_id WHERE m.id = ? AND job.phase = 'failed'
  AND job.ghes_import_id IS NULL AND job.archive_path IS NOT NULL
  AND m.github_migration_id IS NULL AND m.source_export_id IS NULL
  AND (m.pipeline_step IS NULL OR m.pipeline_step IN ('preflight','source_export','source_export_ready'))`;

export function hasCheckedImportExport(leader: string): boolean {
  return !!getDb()
    .query(`SELECT 1 ${CHECKED_EXPORT} AND item.import_position = 0 AND item.archive_missing IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM migration_batch_items sibling WHERE sibling.batch_id=item.batch_id
    AND sibling.import_number=item.import_number AND sibling.import_position IS NOT NULL
    AND sibling.archive_missing IS NULL)`)
    .get(leader);
}

export function hasFreshExportCheckpoint(id: string): boolean {
  return !!getDb()
    .query(
      `SELECT 1 ${CHECKED_EXPORT} AND item.fresh_export_job_id = job.id AND m.pipeline_step IS NULL`,
    )
    .get(id);
}

export function markCheckedExportForRestart(id: string): boolean {
  return (
    getDb()
      .query(`UPDATE migration_batch_items SET fresh_export_job_id =
    (SELECT id FROM ghes_import_jobs WHERE migration_id = ?) WHERE migration_id = ?
    AND EXISTS (SELECT 1 ${CHECKED_EXPORT} AND item.archive_missing IS NOT NULL)`)
      .run(id, id, id).changes === 1
  );
}

// The excluded leader still owns its files. Select only the job explicitly marked by restart.
export function excludedExportOwners(memberId: string) {
  return queryAll(
    getDb().query(`SELECT item.migration_id AS id FROM migration_batch_items item
      JOIN ghes_import_jobs job ON job.id = item.fresh_export_job_id AND job.migration_id = item.migration_id
      WHERE (item.batch_id, item.import_number) = (SELECT batch_id, import_number FROM migration_batch_items WHERE migration_id = ?)
      AND item.import_position IS NULL AND item.archive_missing = 1 AND job.phase = 'failed'
      AND job.ghes_import_id IS NULL`),
    z.object({ id: z.string() }).describe("excluded shared export owner"),
    memberId,
  );
}

// Drop only the local checkpoint observed before ownership-checked exporter cleanup.
export function clearStoppedGroupExport(jobId: string, migrationId: string, phase: string) {
  const db = getDb();
  db.transaction(() => {
    const removed = db
      .query(`DELETE FROM ghes_import_jobs WHERE id = ? AND migration_id = ?
      AND phase = ? AND phase IN ('exporting','archive_ready','archive_review','failed','cancelled')
      AND ghes_import_id IS NULL AND source_was_archived IS NOT 0`)
      .run(jobId, migrationId, phase);
    if (
      removed.changes !== 1 ||
      db
        .query(`UPDATE migrations SET pipeline_step = NULL WHERE id = ?
      AND pipeline_step IN ('source_export','source_export_ready') AND github_migration_id IS NULL AND source_export_id IS NULL`)
        .run(migrationId).changes !== 1
    )
      throw new Error("Shared export checkpoint changed during cleanup");
  }).immediate();
}
