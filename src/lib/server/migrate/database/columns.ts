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
  "target_counts_observed_at",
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

// Capture the ordered active membership before submitting the runner command.
// Excluded repositories retain their history outside the active membership.
export const RUNNER_GROUP_SQL = `(SELECT json_array(head.batch_id, head.import_number,
    (SELECT json_group_array(json(identity)) FROM (
      SELECT json_array(m.id, item.import_position, m.started_at, m.source_org, m.source_repo,
        m.target_repo, m.request_options, m.owned_import_digest, m.pipeline_step) AS identity
      FROM migration_batch_items item JOIN migrations m ON m.id = item.migration_id
      WHERE (item.batch_id, item.import_number) = (head.batch_id, head.import_number)
        AND item.import_position IS NOT NULL ORDER BY item.import_position)),
    migrations.owner_user_id, migrations.source_provider, migrations.source_api_url, migrations.target_org)
  FROM migration_batch_items head JOIN ghes_batch_grouping g ON g.id = head.batch_id AND g.enabled = 1
  JOIN migration_batch_items item USING (batch_id, import_number)
  JOIN migrations m ON m.id = item.migration_id
  WHERE head.migration_id = migrations.id AND head.batch_id = migrations.batch_id
    AND head.import_position = 0 AND head.import_number > 0 AND item.import_position IS NOT NULL
  GROUP BY head.migration_id
  HAVING COUNT(*) = MAX(item.import_position) + 1 AND MIN(item.import_position) = 0
    AND MIN(m.batch_id IS head.batch_id AND m.owner_user_id IS migrations.owner_user_id
      AND m.source_provider = migrations.source_provider AND m.source_api_url = migrations.source_api_url
      AND m.target_platform = migrations.target_platform AND m.target_profile_id = migrations.target_profile_id
      AND m.target_api_url = migrations.target_api_url AND m.target_org = migrations.target_org
      AND m.source_org IS item.source_org COLLATE BINARY AND m.source_repo IS item.source_repo COLLATE BINARY
      AND m.target_repo IS item.target_repo COLLATE BINARY))`;

const GROUP_RUNNER_RELEASE_SQL = `(${RUNNER_RELEASE_SQL} AND job.runner_binding IS NOT NULL
  AND job.slot_attempt IS NOT NULL AND job.runner_group = ${RUNNER_GROUP_SQL}
  AND NOT EXISTS (SELECT 1 FROM migration_batch_items head JOIN migration_batch_items item USING (batch_id, import_number)
    JOIN migrations m ON m.id = item.migration_id
    WHERE head.migration_id = migrations.id AND item.import_position IS NOT NULL
    AND (m.state != 'reconciliation_required' OR m.github_migration_id IS NOT NULL OR m.source_export_id IS NOT NULL
      OR (m.id != migrations.id AND (m.pipeline_step IS NOT NULL OR EXISTS
        (SELECT 1 FROM ghes_import_jobs sibling WHERE sibling.migration_id = m.id))))))`;

// An ungrouped import has exactly one admitted repository. Use its saved batch
// item to bind the acknowledgement without deriving or modifying the runner receipt.
const RUNNER_BATCH_MEMBER_SQL = `(SELECT json_array(item.batch_id, item.migration_id,
    migrations.owner_user_id, migrations.source_provider, migrations.source_api_url,
    item.source_org, item.source_repo, migrations.target_org, item.target_repo,
    migrations.request_options, migrations.pipeline_step)
  FROM migration_batch_items item JOIN ghes_batch_grouping g ON g.id = item.batch_id AND g.enabled = 0
  WHERE item.migration_id = migrations.id AND item.batch_id = migrations.batch_id
    AND item.import_number IS NULL AND item.import_position IS NULL
    AND migrations.owned_import_digest IS NULL
    AND migrations.source_org IS item.source_org COLLATE BINARY
    AND migrations.source_repo IS item.source_repo COLLATE BINARY
    AND migrations.target_repo IS item.target_repo COLLATE BINARY)`;

const BATCH_MEMBER_RUNNER_RELEASE_SQL = `(${RUNNER_RELEASE_SQL} AND job.runner_binding IS NOT NULL
  AND job.slot_attempt IS NOT NULL AND job.runner_group IS NULL
  AND migrations.state = 'reconciliation_required' AND migrations.github_migration_id IS NULL
  AND migrations.source_export_id IS NULL AND ${RUNNER_BATCH_MEMBER_SQL} IS NOT NULL)`;

export const BATCH_RUNNER_RELEASE_SQL = `(${GROUP_RUNNER_RELEASE_SQL} OR ${BATCH_MEMBER_RUNNER_RELEASE_SQL})`;

export const BATCH_RUNNER_RECEIPT_SQL = `json_array(COALESCE(job.runner_group, ${RUNNER_BATCH_MEMBER_SQL}), job.runner_release, job.release_evidence, job.released_at)`;

export const ACKNOWLEDGED_BATCH_MEMBERS_SQL = `SELECT member.migration_id FROM ghes_import_jobs job
  JOIN migrations ON migrations.id = job.migration_id
  JOIN migration_batch_items head ON head.migration_id = migrations.id
  JOIN migration_batch_items member ON (member.batch_id, member.import_number) = (head.batch_id, head.import_number)
  WHERE job.runner_ack_receipt IS NOT NULL AND job.runner_ack_receipt = ${BATCH_RUNNER_RECEIPT_SQL}
    AND member.import_position IS NOT NULL AND ${GROUP_RUNNER_RELEASE_SQL}
  UNION ALL SELECT migrations.id FROM ghes_import_jobs job
  JOIN migrations ON migrations.id = job.migration_id
  WHERE job.runner_ack_receipt IS NOT NULL AND job.runner_ack_receipt = ${BATCH_RUNNER_RECEIPT_SQL}
    AND ${BATCH_MEMBER_RUNNER_RELEASE_SQL}`;

export const RECOVERABLE_CHECKPOINT_SQL = `(
  NULLIF(github_migration_id, '') IS NOT NULL OR ${PRE_IMPORT_EXPORT_SQL} OR ${LOCAL_ARCHIVE_REVIEW_SQL}
  OR (target_platform = 'ghes' AND EXISTS (
    SELECT 1 FROM ghes_import_jobs job WHERE job.migration_id = migrations.id
      AND job.runner_binding IS NULL AND job.verification_unlock_claimed_at IS NULL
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
  AND (job.verification_hold IS NOT NULL OR job.runner_binding IS NOT NULL OR job.phase IN ('importing', 'restoring_grants')
    OR (job.phase IN ('mapping', 'auditing', 'unlocking') AND COALESCE(job.ghes_import_id, '') = '')
    OR (job.phase IN ('failed', 'cancelled', 'reconciliation_required') AND COALESCE(job.ghes_import_id, '') != ''))))`;

export const EVENTS_THIS_ATTEMPT_SQL = `e.migration_id = migrations.id AND e.event_type = 'step'
  AND e.id > (SELECT COALESCE(MAX(id), 0) FROM events WHERE migration_id = migrations.id AND event_type = 'restart')`;
