import {
  NATIVE_EXPORT_STEP_SQL,
  REMOTE_WRITE_STEP_SQL,
  RESUMABLE_GHES_JOB_SQL,
} from "./remote-write-steps";

const MIGRATION_COLUMNS = [
  "id",
  "batch_id",
  "github_migration_id",
  "source_export_id",
  "source_provider",
  "source_api_url",
  "target_profile_id",
  "target_platform",
  "target_api_url",
  "source_org",
  "source_repo",
  "target_org",
  "target_repo",
  "state",
  "failure_reason",
  "migration_log_url",
  "warnings_count",
  "source_counts",
  "target_counts",
  "started_at",
  "completed_at",
  "elapsed_seconds",
  "pipeline_step",
  "auth_mode",
  "request_options",
  "source_size_kb",
] as const;

export const MIGRATION_COLS = MIGRATION_COLUMNS.join(", ");

// Only a checkpoint *before* the target write permits restarting from a native export.
export const PRE_IMPORT_EXPORT_SQL = `(target_platform = 'ghec' AND source_provider IN ('gitlab', 'bitbucket-server')
    AND github_migration_id IS NULL
    AND NULLIF(source_export_id, '') IS NOT NULL
    AND COALESCE(${NATIVE_EXPORT_STEP_SQL}, 0))`;

export const LOCAL_ARCHIVE_REVIEW_SQL = `(target_platform = 'ghes' AND source_provider IN ('gitlab','bitbucket-server')
  AND pipeline_step IS 'source_export' AND github_migration_id IS NULL AND source_export_id IS NULL
  AND EXISTS (SELECT 1 FROM ghes_import_jobs job WHERE job.migration_id = migrations.id
    AND job.runner_binding IS NULL AND job.phase = 'archive_review' AND job.ghes_import_id IS NULL AND job.archive_path IS NOT NULL
    AND job.archive_sha256 IS NOT NULL AND job.review_identities IS NOT NULL))`;

// An orphaned receipt proves inactivity only. Never turn it into a resumable GUID.
export const RUNNER_CONTEXT_SQL = `json_array(job.id, job.migration_id, job.slot_attempt, job.phase,
  job.ghes_import_id, migrations.started_at, migrations.target_profile_id, migrations.target_api_url)`;
export const RUNNER_RELEASE_SQL = `COALESCE(job.runner_context = ${RUNNER_CONTEXT_SQL}
  AND job.released_at IS NOT NULL AND job.release_evidence IN ('finished','never_started','operator_confirmed_inactive')
  AND migrations.target_platform = 'ghes' AND job.runner_release = json_array(job.runner_context, job.runner_binding), 0)`;

export const RECOVERABLE_CHECKPOINT_SQL = `(
  NULLIF(github_migration_id, '') IS NOT NULL OR ${PRE_IMPORT_EXPORT_SQL} OR ${LOCAL_ARCHIVE_REVIEW_SQL}
  OR (target_platform = 'ghes' AND EXISTS (
    SELECT 1 FROM ghes_import_jobs job WHERE job.migration_id = migrations.id
      AND job.runner_binding IS NULL
      AND (job.runner_context IS NULL OR job.phase NOT IN ('preparing','auditing','unlocking'))
      AND ${RESUMABLE_GHES_JOB_SQL}
  ))
)`;

export const UNRESOLVED_REMOTE_WORK_SQL = `(state = 'cancelling' OR github_migration_id IS NOT NULL
  OR source_export_id IS NOT NULL OR ${REMOTE_WRITE_STEP_SQL}
  OR EXISTS (SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id))`;

// An excluded repository stays in its original import for failure history.
export const EXCLUDED_GROUP_MEMBER_SQL = `EXISTS (SELECT 1 FROM migration_batch_items
  WHERE migration_id = migrations.id AND import_number IS NOT NULL AND import_position IS NULL)`;

// The same prepared GUID can be used by another attempt. Missing or mismatched
// evidence never releases a hold or authorizes continuation.
export const RELEASED_GHES_SLOT_SQL = `COALESCE(job.slot_attempt = job.released_attempt AND job.released_at IS NOT NULL
      AND job.released_guid = job.ghes_import_id AND job.released_phase = job.phase
      AND migrations.target_platform = 'ghes' AND job.released_api_url = migrations.target_api_url
      AND job.released_profile = migrations.target_profile_id AND job.released_start = migrations.started_at
      AND ((job.phase IN ('mapping', 'mapping_review') AND job.release_evidence IN
        ('mapping_decision','conflicts','map_rejected','mapping_audit'))
        OR (job.phase = 'mapping' AND job.release_evidence = 'cancelled_after_map')
        OR (job.phase = 'auditing' AND job.release_evidence IN
        ('failed_records','repository_audit','repository_readback','identity_audit','team_readback','permission_readback'))), 0)`;

// A shared continuation may retain its leader's export step while queued for the same GUID.
export const GROUP_MAPPING_CHECKPOINT_SQL = `EXISTS (SELECT 1 FROM migration_batch_items member
  JOIN ghes_import_jobs job ON job.migration_id = member.migration_id
  WHERE member.migration_id = migrations.id AND member.import_position = 0 AND job.runner_binding IS NULL
    AND job.archive_path IS NOT NULL AND ((job.phase = 'mapping_review' AND ${RELEASED_GHES_SLOT_SQL})
      OR (job.phase = 'archive_review' AND job.ghes_import_id IS NULL AND job.review_identities IS NOT NULL
        AND job.archive_sha256 IS NOT NULL AND migrations.pipeline_step = 'source_export')))`;

/**
 * Durable evidence that contradicts the admitted route: saved options naming another
 * destination, a queued row that still holds remote IDs (a restart clears them), or a
 * checkpoint kind the target platform never writes. Such a row is never started or
 * resumed; it keeps its IDs and waits for review.
 */
export const CONTRADICTORY_ROUTE_EVIDENCE_SQL = `(
  CASE WHEN json_valid(request_options)
    THEN COALESCE(NULLIF(json_extract(request_options, '$.targetProfileId'), ''), target_profile_id)
      != target_profile_id
    ELSE 0 END
  OR (state = 'queued' AND (github_migration_id IS NOT NULL OR source_export_id IS NOT NULL
    OR (pipeline_step IS NOT NULL AND NOT (pipeline_step = 'source_export' AND (${GROUP_MAPPING_CHECKPOINT_SQL} OR ${LOCAL_ARCHIVE_REVIEW_SQL})))))
  OR (target_platform != 'ghes' AND EXISTS (
    SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id))
  OR (target_platform = 'ghes' AND (github_migration_id IS NOT NULL OR source_export_id IS NOT NULL))
)`;

export const CONTRADICTORY_ROUTE_EVIDENCE_REASON =
  "Saved route and checkpoint evidence is inconsistent; inspect the source and target before restarting";

export const MANUAL_GHES_IMPORT_SQL = `(target_platform = 'ghes' AND EXISTS (
  SELECT 1 FROM ghes_import_jobs job WHERE job.migration_id = migrations.id
  AND (job.runner_binding IS NOT NULL OR job.phase IN ('importing', 'restoring_grants')
    OR (job.phase IN ('mapping', 'auditing', 'unlocking') AND COALESCE(job.ghes_import_id, '') = '')
    OR (job.phase IN ('failed', 'cancelled', 'reconciliation_required') AND COALESCE(job.ghes_import_id, '') != ''))))`;

export const EVENTS_THIS_ATTEMPT_SQL = `e.migration_id = migrations.id AND e.event_type = 'step'
  AND e.id > (SELECT COALESCE(MAX(id), 0) FROM events WHERE migration_id = migrations.id AND event_type = 'restart')`;
