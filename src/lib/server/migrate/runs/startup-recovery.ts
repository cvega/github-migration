/**
 * The first phase of startup recovery. It runs when the migrate store opens,
 * again in `./recovery` before runs resume, and at production shutdown.
 * Restart classification fails provably local interruptions, quarantines
 * ambiguous remote writes, and leaves durable server-auth checkpoints for
 * `./recovery` to resume.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Migration } from "$lib/migrate/types";
import {
  ACTIVE_MIGRATION_STATES,
  EXECUTING_MIGRATION_STATES,
  migrationStatesSql,
} from "$lib/migration-state";
import { queryAll, storedValue } from "$lib/server/core/db";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import {
  isSourceProvider,
  matchSourceEdition,
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "$lib/source-provider";
import {
  CONTRADICTORY_ROUTE_EVIDENCE_REASON,
  CONTRADICTORY_ROUTE_EVIDENCE_SQL,
  RECOVERABLE_CHECKPOINT_SQL,
  UNRESOLVED_REMOTE_WORK_SQL,
} from "../database/columns";
import { resolveSavedDestination } from "../saved-destination";

// Startup recovery must judge each row on its own and keep opening the store, so
// these scans admit any SQLite value. A value that is not text is then read as one
// no admitted destination or supported source can hold, which fails or quarantines
// only that row, and the original value is bound back unchanged to match it.
const savedDestinationRowSchema = z
  .object({
    id: storedValue,
    state: storedValue,
    target_profile_id: storedValue,
    target_platform: storedValue,
    target_api_url: storedValue,
    target_org: storedValue,
    target_repo: storedValue,
    source_repo: storedValue,
    request_options: storedValue,
  })
  .describe("migration saved destination");

type SavedDestinationRow = z.output<typeof savedDestinationRowSchema>;

const activeConnectionRowSchema = z
  .object({
    source_provider: storedValue,
    source_api_url: storedValue,
    target_platform: storedValue,
  })
  .describe("active migration connection");

/** Distinct per column, so two unreadable columns never compare equal to each other. */
function destinationText(row: SavedDestinationRow, column: keyof SavedDestinationRow): string {
  const value = row[column];
  return typeof value === "string" ? value : `\u0000unreadable ${column}`;
}

/** Saved options that are not text are as unreadable as malformed JSON. */
function savedOptionsText(value: SavedDestinationRow["request_options"]): string | null {
  return typeof value === "string" || value === null ? value : "";
}

/**
 * Fail every queued or recoverable env-auth run whose saved destination is missing or
 * contradicts its admitted target, before any source or target access. Only the
 * outcome is recorded; saved options, remote IDs and checkpoints stay as they are.
 */
function failInconsistentSavedDestinations(db: Database, now: string): void {
  const runs = queryAll(
    db.query(
      `SELECT id, state, target_profile_id, target_platform, target_api_url, target_org,
         target_repo, source_repo, request_options
       FROM migrations
       WHERE state IN ('queued', ${migrationStatesSql(EXECUTING_MIGRATION_STATES)})
         AND auth_mode IN ('env-app', 'env-pat') AND id NOT LIKE 'seed-%' AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_position IS NOT NULL)`,
    ),
    savedDestinationRowSchema,
  );
  const fail = db.prepare(
    `UPDATE migrations SET state = CASE WHEN ${UNRESOLVED_REMOTE_WORK_SQL} THEN 'reconciliation_required' ELSE 'failed' END, failure_reason = ?, completed_at = ?
     WHERE id = ? AND state = ?`,
  );
  for (const run of runs) {
    const { cause } = resolveSavedDestination({
      targetProfileId: destinationText(run, "target_profile_id"),
      targetPlatform: destinationText(run, "target_platform") as Migration["targetPlatform"],
      targetApiUrl: destinationText(run, "target_api_url"),
      targetOrg: destinationText(run, "target_org"),
      targetRepo: destinationText(run, "target_repo"),
      sourceRepo: destinationText(run, "source_repo"),
      requestOptions: savedOptionsText(run.request_options),
    });
    if (cause) fail.run(cause, now, run.id, run.state);
  }
}

function activeConnections(db: Database, active: string) {
  return queryAll(
    db.query(
      `SELECT DISTINCT source_provider, source_api_url, target_platform FROM migrations WHERE ${active}`,
    ),
    activeConnectionRowSchema,
  );
}

/** A stored URL that is not text matches no edition, so it is reported as invalid. */
function storedSourceEdition(provider: SourceProvider, url: unknown) {
  return typeof url === "string" ? matchSourceEdition(provider, url) : null;
}

/** Why a connection's runs cannot continue, or null for a supported source route. */
function unsupportedConnectionReason(
  connection: z.infer<typeof activeConnectionRowSchema>,
): string | null {
  if (!isSourceProvider(connection.source_provider)) return null;
  const edition = storedSourceEdition(connection.source_provider, connection.source_api_url);
  const unsupportedCloud =
    edition?.id === "bitbucket-cloud" && connection.source_api_url !== BITBUCKET_CLOUD_API_URL;
  if (edition?.support.status === "supported" && !unsupportedCloud) return null;
  if (unsupportedCloud) return "Unsupported Bitbucket Cloud route";
  return edition && edition.support.status !== "supported"
    ? edition.support.reason
    : "Persisted source API URL is invalid";
}

/**
 * Stop every active run on an unsupported or invalid source connection. A queued
 * run that never wrote anything fails; any other run may have a remote side effect
 * and is quarantined for review.
 */
function stopUnsupportedConnections(db: Database, active: string, now: string): void {
  const stop = db.prepare(
    `UPDATE migrations
     SET state = CASE WHEN state = 'queued' AND github_migration_id IS NULL
       AND source_export_id IS NULL AND pipeline_step IS NULL
       AND NOT EXISTS (SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id)
       THEN 'failed' ELSE 'reconciliation_required' END,
       failure_reason = ?, completed_at = ?
     WHERE ${active} AND source_provider = ? AND source_api_url = ? AND target_platform = ?`,
  );
  for (const connection of activeConnections(db, active)) {
    const reason = unsupportedConnectionReason(connection);
    if (reason === null) continue;
    stop.run(
      reason,
      now,
      connection.source_provider,
      connection.source_api_url,
      connection.target_platform,
    );
  }
}

/** Quarantine active rows whose saved route contradicts their checkpoints. */
function quarantineContradictoryRouteEvidence(db: Database, active: string, now: string): void {
  db.prepare(
    `UPDATE migrations SET state = 'reconciliation_required', failure_reason = ?, completed_at = ?
     WHERE ${active} AND ${CONTRADICTORY_ROUTE_EVIDENCE_SQL}`,
  ).run(CONTRADICTORY_ROUTE_EVIDENCE_REASON, now);
}

// A shared export, upload, or import may have a checkpoint only on its leader.
// Classify retained members together before single-run recovery can resume that job.
function stopInterruptedGroups(db: Database, active: string, now: string): number {
  return db
    .prepare(
      `WITH members AS MATERIALIZED (
        SELECT id, item.batch_id, import_number, state,
          (SELECT failure_reason FROM ghes_import_jobs WHERE migration_id = migrations.id
            AND phase = 'restoring_grants' AND item.import_position = 0) AS pending_grants,
          (${UNRESOLVED_REMOTE_WORK_SQL} OR ${CONTRADICTORY_ROUTE_EVIDENCE_SQL}) AS uncertain
        FROM migrations JOIN migration_batch_items item ON item.migration_id = id
        WHERE item.import_position IS NOT NULL AND id NOT LIKE 'seed-%'
      ), interrupted AS (
        SELECT batch_id, import_number, MAX(pending_grants) AS grant_reason, MAX(uncertain OR state = 'reconciliation_required') AS needs_review
        FROM members GROUP BY batch_id, import_number HAVING MAX(state != 'queued') AND MAX(${active})
      )
      UPDATE migrations SET
        state = CASE WHEN needs_review THEN 'reconciliation_required' ELSE 'failed' END,
        failure_reason = CASE WHEN grant_reason IS NOT NULL THEN grant_reason WHEN needs_review
          THEN 'Server restarted with an unresolved shared import. An administrator must check the import before continuing.'
          ELSE 'Server restarted during shared import before any remote write' END,
        completed_at = ?
      FROM members JOIN interrupted USING (batch_id, import_number)
      WHERE migrations.id = members.id AND migrations.state IN (${migrationStatesSql(ACTIVE_MIGRATION_STATES)})`,
    )
    .run(now).changes;
}

/** Named SQLite bindings for every known source provider, plus `$now`. */
function knownProviderBindings(now: string): {
  bindings: Record<string, string>;
  placeholders: string;
} {
  const bindings: Record<string, string> = { $now: now };
  const placeholders = SOURCE_PROVIDERS.map((provider, index) => {
    const name = `$provider_${index}`;
    bindings[name] = provider;
    return name;
  }).join(", ");
  return { bindings, placeholders };
}

/**
 * Fail or quarantine every remaining active run of a known provider that the
 * manager cannot resume: runs missing their auth mode or a
 * recoverable checkpoint. Returns how many runs were stopped.
 */
function stopUnrecoverableRuns(db: Database, now: string): number {
  const { bindings, placeholders } = knownProviderBindings(now);
  return db
    .prepare(
      `UPDATE migrations
       SET state = CASE
             WHEN ${UNRESOLVED_REMOTE_WORK_SQL}
               THEN 'reconciliation_required'
             ELSE 'failed'
           END,
           failure_reason = CASE
             WHEN ${UNRESOLVED_REMOTE_WORK_SQL}
               THEN COALESCE((SELECT failure_reason FROM ghes_import_jobs WHERE migration_id = migrations.id
                 AND phase = 'restoring_grants'), 'Server restarted with an unresolved remote migration outcome')
             ELSE 'Server restarted during migration'
           END,
           completed_at = $now
      WHERE state IN (${migrationStatesSql(ACTIVE_MIGRATION_STATES)})
         AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_position IS NOT NULL)
         AND source_provider IN (${placeholders})
         AND id NOT LIKE 'seed-%'
         AND NOT (
           coalesce(auth_mode IN ('env-app', 'env-pat'), 0)
           AND state IN (${migrationStatesSql(EXECUTING_MIGRATION_STATES)})
           AND ${RECOVERABLE_CHECKPOINT_SQL}
         )
         AND NOT (coalesce(auth_mode IN ('env-app', 'env-pat'), 0) AND state = 'queued')`,
    )
    .run(bindings).changes;
}

/**
 * On startup, fail migrations that never crossed a remote side-effect boundary
 * and quarantine ambiguous remote starts/cancellations for operator review.
 * Recoverable env-auth runs (a running/pending one with a GitHub migration ID
 * or a durable native export checkpoint, or a queued one) are left for the
 * manager. The native checkpoint is GitLab's acknowledged-export sentinel or
 * Bitbucket's export ID. A `source_export` step without that marker is an
 * ambiguous provider write and therefore requires reconciliation.
 *
 * The passes run in order so each records its own reason: unsupported source
 * connections are inspected before credentials or normal recovery can consume
 * checkpoints, and contradictory rows are quarantined before any queue or resume
 * path can start fresh work from them.
 */
export function recoverInterruptedMigrations(db: Database, nowMs: number = Date.now()): void {
  const now = new Date(nowMs).toISOString();
  const active = `state IN (${migrationStatesSql(ACTIVE_MIGRATION_STATES)}) AND id NOT LIKE 'seed-%'`;
  const groupsStopped = stopInterruptedGroups(db, active, now);
  const individual = `${active} AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_position IS NOT NULL)`;
  stopUnsupportedConnections(db, individual, now);
  failInconsistentSavedDestinations(db, now);
  quarantineContradictoryRouteEvidence(db, individual, now);
  const stopped = groupsStopped + stopUnrecoverableRuns(db, now);
  if (stopped > 0) {
    console.log(
      `[migrate] Stopped ${stopped} interrupted migration(s); check Failed and Needs review before restarting`,
    );
  }
}
