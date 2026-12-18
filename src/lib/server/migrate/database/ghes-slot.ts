import type { Migration } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";

type Evidence =
  | "cancelled_after_map"
  | "mapping_decision"
  | "conflicts"
  | "map_rejected"
  | "mapping_audit"
  | "failed_records"
  | "repository_audit"
  | "repository_readback"
  | "identity_audit"
  | "team_readback"
  | "permission_readback";

interface ReviewStop {
  attempt: string;
  guid: string;
  evidence: Evidence;
  migration: Migration;
}

// Each claim has a unique signal. Only a terminal check can nominate a release,
// and only the owner settling that executor can commit it.
const stops = new WeakMap<AbortSignal, ReviewStop>();

export function beginApplianceAttempt(migration: Migration, jobId: string, owner?: AbortSignal) {
  const attempt = crypto.randomUUID();
  if (owner) stops.delete(owner);
  const claimed = getDb()
    .query(
      "UPDATE ghes_import_jobs SET slot_attempt = ? WHERE id = ? AND migration_id = ? AND runner_binding IS NULL",
    )
    .run(attempt, jobId, migration.id);
  if (claimed.changes !== 1) throw new Error("GHES import checkpoint changed");
  const reviewStop = (guid: string, evidence: Evidence) => {
    if (owner) stops.set(owner, { attempt, guid, evidence, migration });
  };
  return {
    attempt,
    reviewStop,
    ownsUpload: (path: string, sha: string) =>
      !!getDb()
        .query(`SELECT 1 FROM ghes_import_jobs WHERE id = ? AND migration_id = ?
      AND slot_attempt = ? AND phase = 'preparing' AND ghes_import_id IS NULL
      AND archive_path = ? AND archive_sha256 = ?`)
        .get(jobId, migration.id, attempt, path, sha),
  };
}

export function releaseReviewedAttempt(
  id: string,
  owner?: AbortSignal,
  settlement: "review" | "cancellation" = "review",
) {
  const cancelling = settlement === "cancellation";
  if (!owner || owner.aborted !== cancelling) return;
  const stop = stops.get(owner);
  if (!stop || stop.migration.id !== id) return;
  const { migration, attempt, guid, evidence } = stop;
  if ((evidence === "cancelled_after_map") !== cancelling) return;
  getDb()
    .query(`UPDATE ghes_import_jobs SET released_attempt = slot_attempt,
      released_guid = ghes_import_id, released_phase = phase, released_api_url = $api,
      released_profile = $profile, released_start = $start, release_evidence = $evidence, released_at = $time
    WHERE migration_id = $id AND slot_attempt = $attempt AND released_attempt IS NOT slot_attempt
      AND ghes_import_id = $guid AND phase IN ('mapping','mapping_review','auditing')
      AND ($evidence != 'cancelled_after_map' OR phase = 'mapping')
      AND EXISTS (SELECT 1 FROM migrations WHERE id = $id
        AND state = 'reconciliation_required' AND target_platform = 'ghes'
        AND target_api_url = $api AND target_profile_id = $profile AND started_at = $start)`)
    .run({
      $api: migration.targetApiUrl,
      $profile: migration.targetProfileId,
      $start: migration.startedAt,
      $evidence: evidence,
      $time: new Date().toISOString(),
      $id: id,
      $attempt: attempt,
      $guid: guid,
    });
}
