import { z } from "zod";
import { getDb, lenientText, parseIdentifiedRow } from "$lib/server/core/db";
import { type GhesImportJob, type GhesImportJobPhase, isGhesImportJobPhase } from "../ghes/job";

const IMPORT_JOB_COLS = `id, migration_id, phase, exporter_job_id, archive_path,
	archive_sha256, ghes_import_id, source_was_archived, failure_reason, created_at, updated_at, requires_identity_audit, verification_mapping_sha256`;

/** Columns in the order they are checked, so the first failure keeps its established name. */
const importJobRow = z.object({
  id: z.string({ error: "missing id" }),
  migration_id: z.string({ error: "missing migration_id" }),
  phase: z.custom<GhesImportJobPhase>(isGhesImportJobPhase, { error: "invalid phase" }),
  created_at: z.string({ error: "missing timestamps" }),
  updated_at: z.string({ error: "missing timestamps" }),
  exporter_job_id: lenientText,
  archive_path: lenientText,
  archive_sha256: lenientText,
  ghes_import_id: lenientText,
  // Only the stored flags 0 and 1 are a known archive state.
  source_was_archived: z
    .unknown()
    .transform((value) => (value === 0 ? false : value === 1 ? true : null)),
  requires_identity_audit: z.union([z.literal(0), z.literal(1)]),
  failure_reason: lenientText,
  verification_mapping_sha256: z.string().nullable(),
});

function rowToGhesImportJob(row: unknown): GhesImportJob {
  const job = parseIdentifiedRow(importJobRow, row, "GHES import job");
  return {
    ...(job.requires_identity_audit ? { requiresIdentityAudit: true as const } : {}),
    ...(job.verification_mapping_sha256 && {
      verificationMappingSha256: job.verification_mapping_sha256,
    }),
    id: job.id,
    migrationId: job.migration_id,
    phase: job.phase,
    exporterJobId: job.exporter_job_id,
    archivePath: job.archive_path,
    archiveSha256: job.archive_sha256,
    ghesImportId: job.ghes_import_id,
    sourceWasArchived: job.source_was_archived,
    failureReason: job.failure_reason,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
  };
}

export function insertGhesImportJob(job: GhesImportJob): void {
  getDb()
    .prepare(
      `INSERT INTO ghes_import_jobs (${IMPORT_JOB_COLS})
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      job.id,
      job.migrationId,
      job.phase,
      job.exporterJobId,
      job.archivePath,
      job.archiveSha256,
      job.ghesImportId,
      job.sourceWasArchived === null ? null : job.sourceWasArchived ? 1 : 0,
      job.failureReason,
      job.createdAt,
      job.updatedAt,
      Number(job.requiresIdentityAudit ?? false),
      job.verificationMappingSha256 ?? null,
    );
}

/** Keep the old lock attribution durable until its replacement pending row exists. */
export function beginGhesImportJob(job: GhesImportJob, previousId?: string): void {
  getDb().transaction(() => {
    if (previousId && !deleteGhesImportJob(previousId))
      throw new Error("Prior GHES export checkpoint is missing");
    insertGhesImportJob(job);
  })();
}

export function getGhesImportJob(id: string): GhesImportJob | null {
  const row = getDb()
    .prepare(`SELECT ${IMPORT_JOB_COLS} FROM ghes_import_jobs WHERE id = ?`)
    .get(id);
  return row ? rowToGhesImportJob(row) : null;
}

export function getGhesImportJobByMigrationId(migrationId: string): GhesImportJob | null {
  const row = getDb()
    .prepare(`SELECT ${IMPORT_JOB_COLS} FROM ghes_import_jobs WHERE migration_id = ?`)
    .get(migrationId);
  return row ? rowToGhesImportJob(row) : null;
}

export function clearReleasedSourceLock(migrationId: string): void {
  getDb()
    .prepare(
      "UPDATE ghes_import_jobs SET source_was_archived = NULL WHERE migration_id = ? AND source_was_archived = 0",
    )
    .run(migrationId);
}

export function deleteGhesImportJob(id: string): boolean {
  return getDb().prepare("DELETE FROM ghes_import_jobs WHERE id = ?").run(id).changes === 1;
}

export function updateGhesImportJobCheckpoint(
  id: string,
  phase: GhesImportJobPhase,
  extras: {
    requiresIdentityAudit?: boolean;
    verificationMappingSha256?: string;
    exporterJobId?: string;
    archivePath?: string;
    archiveSha256?: string;
    ghesImportId?: string;
    sourceWasArchived?: boolean;
    failureReason?: string;
  } = {},
  updatedAt: string = new Date().toISOString(),
): boolean {
  const result = getDb()
    .prepare(
      `UPDATE ghes_import_jobs SET
				 phase = $phase,
         verification_mapping_sha256 = COALESCE($verification_mapping_sha256, verification_mapping_sha256),
         requires_identity_audit = COALESCE($requires_identity_audit, requires_identity_audit),
				 exporter_job_id = COALESCE($exporter_job_id, exporter_job_id),
				 archive_path = COALESCE($archive_path, archive_path),
				 archive_sha256 = COALESCE($archive_sha256, archive_sha256),
				 ghes_import_id = COALESCE($ghes_import_id, ghes_import_id),
				 source_was_archived = COALESCE($source_was_archived, source_was_archived),
				 failure_reason = $failure_reason,
				 updated_at = $updated_at
			 WHERE id = $id`,
    )
    .run({
      $id: id,
      $phase: phase,
      $verification_mapping_sha256: extras.verificationMappingSha256 ?? null,
      $requires_identity_audit:
        extras.requiresIdentityAudit === undefined ? null : Number(extras.requiresIdentityAudit),
      $exporter_job_id: extras.exporterJobId ?? null,
      $archive_path: extras.archivePath ?? null,
      $archive_sha256: extras.archiveSha256 ?? null,
      $ghes_import_id: extras.ghesImportId ?? null,
      $source_was_archived:
        extras.sourceWasArchived === undefined ? null : extras.sourceWasArchived ? 1 : 0,
      $failure_reason: extras.failureReason ?? null,
      $updated_at: updatedAt,
    });
  return result.changes === 1;
}

export function getRecoverableGhesImportJobs(): GhesImportJob[] {
  const rows = getDb()
    .prepare(
      `SELECT ${IMPORT_JOB_COLS} FROM ghes_import_jobs
			 WHERE phase NOT IN ('succeeded', 'failed', 'cancelled', 'reconciliation_required', 'awaiting_verification')
			 ORDER BY created_at, id`,
    )
    .all();
  return rows.map(rowToGhesImportJob);
}
