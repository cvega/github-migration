/**
 * The Migrate domain's persistence contribution: table DDL,
 * retention, and the first phase of startup recovery. Restart classification
 * fails provably local interruptions, quarantines ambiguous remote writes, and
 * leaves durable server-auth checkpoints for the manager to resume.
 *
 * Registered via `$lib/server/schemas` so {@link initStore} applies it at
 * startup. The query functions themselves live in `./store`.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { Migration } from "$lib/migrate/types";
import {
  ACTIVE_MIGRATION_STATES,
  EXECUTING_MIGRATION_STATES,
  FINISHED_MIGRATION_STATES,
  migrationStatesSql,
} from "$lib/migration-state";
import { config } from "$lib/server/core/config";
import {
  type DomainStore,
  type DurableTableContract,
  queryAll,
  storedValue,
} from "$lib/server/core/db";
import { deleteRetainedRecords, retentionWindow } from "$lib/server/core/retention";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import {
  isSourceProvider,
  matchSourceEdition,
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "$lib/source-provider";
import { resolveSavedDestination } from "../saved-destination";
import {
  CONTRADICTORY_ROUTE_EVIDENCE_REASON,
  CONTRADICTORY_ROUTE_EVIDENCE_SQL,
  RECOVERABLE_CHECKPOINT_SQL,
  UNRESOLVED_REMOTE_WORK_SQL,
} from "./columns";

export const MIGRATE_DURABLE_TABLES = [
  {
    name: "migrations",
    purpose: "One row per repository migration",
    notes:
      "Includes batch ID, source provider, native and GitHub checkpoints, state, pipeline step, auth mode, request options, counts, and timestamps",
  },
  {
    name: "events",
    purpose: "Append-only migration event log",
    notes: "Replayed for SSE catch-up",
  },
  {
    name: "ghes_import_jobs",
    purpose: "Durable exporter-to-GHES import state",
    notes:
      "Stores exporter identity, archive path and hash, ghe-migrator GUID, source lock state, phase, and failure reason",
  },
  {
    name: "migration_batch_items",
    purpose: "Durable batch membership",
    notes: "Enforces unique source and target identities per batch",
  },
  {
    name: "migration_identity_mappings",
    purpose: "Approved source-to-target identity decisions",
    notes: "Scoped by target API, organization, source kind, and source identity",
  },
] as const satisfies readonly DurableTableContract[];

const MIGRATE_DDL = `
  CREATE TABLE IF NOT EXISTS migrations (
    id TEXT PRIMARY KEY,
    batch_id TEXT,
    github_migration_id TEXT,
    source_export_id TEXT,
    source_provider TEXT NOT NULL DEFAULT 'github',
    source_api_url TEXT NOT NULL,
    target_profile_id TEXT NOT NULL DEFAULT 'ghec',
    target_platform TEXT NOT NULL DEFAULT 'ghec',
    target_api_url TEXT NOT NULL DEFAULT 'https://api.github.com',
    source_org TEXT NOT NULL,
    source_repo TEXT NOT NULL,
    target_org TEXT NOT NULL,
    target_repo TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    failure_reason TEXT,
    migration_log_url TEXT,
    warnings_count INTEGER NOT NULL DEFAULT 0,
    source_counts TEXT,
    target_counts TEXT,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    elapsed_seconds REAL,
    pipeline_step TEXT,
    auth_mode TEXT,
    request_options TEXT,
    source_size_kb INTEGER,
    -- Keep ownership when an operator is removed. NULL denotes unrestricted work.
    owner_user_id TEXT
  );

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    migration_id TEXT NOT NULL REFERENCES migrations(id),
    event_type TEXT NOT NULL,
    phase TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ghes_import_jobs (
    id TEXT PRIMARY KEY,
    migration_id TEXT NOT NULL UNIQUE REFERENCES migrations(id) ON DELETE CASCADE,
    phase TEXT NOT NULL DEFAULT 'pending',
    exporter_job_id TEXT,
    archive_path TEXT,
    archive_sha256 TEXT,
    ghes_import_id TEXT,
    source_was_archived INTEGER,
    failure_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS migration_identity_mappings (
    target_api_url TEXT NOT NULL,
    target_org TEXT NOT NULL COLLATE NOCASE,
    source_kind TEXT NOT NULL,
    source_identity TEXT NOT NULL,
    target_login TEXT,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (target_api_url, target_org, source_kind, source_identity)
  );

  CREATE TABLE IF NOT EXISTS migration_batch_items (
    batch_id TEXT NOT NULL,
    source_org TEXT NOT NULL COLLATE NOCASE,
    source_repo TEXT NOT NULL COLLATE NOCASE,
    target_repo TEXT NOT NULL COLLATE NOCASE,
    migration_id TEXT NOT NULL UNIQUE REFERENCES migrations(id) ON DELETE CASCADE,
    PRIMARY KEY (batch_id, source_org, source_repo, target_repo)
  );

  CREATE INDEX IF NOT EXISTS idx_events_migration_id ON events(migration_id);
  CREATE INDEX IF NOT EXISTS idx_events_migration_id_id ON events(migration_id, id);
  CREATE INDEX IF NOT EXISTS idx_events_created_at ON events(migration_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_migrations_state ON migrations(state);
  CREATE INDEX IF NOT EXISTS idx_migrations_batch_id ON migrations(batch_id);
  CREATE INDEX IF NOT EXISTS idx_migrations_started_at ON migrations(started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_migrations_completed_at ON migrations(completed_at DESC);
  CREATE INDEX IF NOT EXISTS idx_ghes_import_jobs_phase ON ghes_import_jobs(phase);
  CREATE INDEX IF NOT EXISTS idx_migrations_owner ON migrations(owner_user_id, started_at DESC) WHERE owner_user_id IS NOT NULL;
`;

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

const retainedIdSchema = z.object({ id: z.string() }).describe("retained migration");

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
         AND auth_mode IN ('env-app', 'env-pat') AND id NOT LIKE 'seed-%'`,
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
 * manager cannot resume: request-auth runs, and env-auth runs without a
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
               THEN 'Server restarted with an unresolved remote migration outcome'
             ELSE 'Server restarted during migration'
           END,
           completed_at = $now
      WHERE state IN (${migrationStatesSql(ACTIVE_MIGRATION_STATES)})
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
  stopUnsupportedConnections(db, active, now);
  failInconsistentSavedDestinations(db, now);
  quarantineContradictoryRouteEvidence(db, active, now);
  const stopped = stopUnrecoverableRuns(db, now);
  if (stopped > 0) {
    console.log(
      `[migrate] Stopped ${stopped} interrupted migration(s); check Failed and Needs review before restarting`,
    );
  }
}

/**
 * Delete terminal migrations older than the age limit or outside the newest
 * row limit. Defaults come from `MIGRATION_RETENTION_DAYS` (90) and
 * `MIGRATION_RETENTION_ROWS` (100,000); zero disables that dimension. Events
 * and batch membership are removed in the same transaction. Active work is
 * never a retention candidate.
 */
export function pruneTerminalMigrationHistory(
  db: Database,
  options: { nowMs?: number; maxAgeDays?: number; maxRows?: number } = {},
): number {
  const window = retentionWindow(
    { nowMs: options.nowMs, maxAgeDays: options.maxAgeDays, maxCount: options.maxRows },
    { maxAgeDays: config.retention.migrationDays, maxCount: config.retention.migrationRows },
  );
  if (!window) return 0;
  const rows = queryAll(
    db.prepare(
      `SELECT id FROM migrations
      WHERE state IN (${migrationStatesSql(FINISHED_MIGRATION_STATES)})
         AND (
           ($max_age_days > 0 AND COALESCE(completed_at, started_at) < $cutoff)
           OR ($max_rows > 0 AND id NOT IN (
             SELECT id FROM migrations
             WHERE state IN (${migrationStatesSql(FINISHED_MIGRATION_STATES)})
             ORDER BY COALESCE(completed_at, started_at) DESC, id DESC
             LIMIT $max_rows
           ))
         )`,
    ),
    retainedIdSchema,
    { $max_age_days: window.maxAgeDays, $cutoff: window.cutoff, $max_rows: window.maxCount },
  );
  if (rows.length === 0) return 0;
  db.transaction(() =>
    deleteRetainedRecords(
      db,
      rows.map(({ id }) => id),
      [
        "DELETE FROM migration_batch_items WHERE migration_id = ?",
        "DELETE FROM events WHERE migration_id = ?",
        "DELETE FROM migrations WHERE id = ?",
      ],
    ),
  )();
  return rows.length;
}

/** Migrate domain store descriptor — see `$lib/server/schemas`. */
export const migrateStore: DomainStore = {
  domain: "migrate",
  version: 11,
  tables: MIGRATE_DURABLE_TABLES,
  applySchema(db) {
    db.transaction(() => db.run(MIGRATE_DDL)).immediate();
  },
  onInit(db) {
    recoverInterruptedMigrations(db);
    const pruned = pruneTerminalMigrationHistory(db);
    if (pruned > 0) console.log(`[migrate] Pruned ${pruned} retained migration(s)`);
  },
};
