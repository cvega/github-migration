/**
 * The Migrate domain's persistence contribution: table DDL and retention.
 * Opening the store first runs startup recovery (`../runs/startup-recovery`)
 * and only then prunes retained history.
 *
 * Registered via `$lib/server/schemas` so {@link initStore} applies it at
 * startup. The query functions themselves live in `./store`.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { FINISHED_MIGRATION_STATES, migrationStatesSql } from "$lib/migration-state";
import { config } from "$lib/server/core/config";
import { type DomainStore, type DurableTableContract, queryAll } from "$lib/server/core/db";
import { deleteRetainedRecords, retentionWindow } from "$lib/server/core/retention";
import { recoverInterruptedMigrations } from "../runs/startup-recovery";

export const MIGRATE_DURABLE_TABLES = [
  {
    name: "dry_run_exports",
    purpose: "Temporary GitLab dry-run exporter cleanup checkpoints",
    notes:
      "Records the exact owned container and configured local archive storage before exporter submission. Removed after confirmed container and file cleanup",
  },
  {
    name: "dry_run_results",
    purpose: "Completed batch readiness checks",
    notes:
      "Owner-scoped selections with admitted nonsecret launch options, route and repository observations including project share status, with private archive-derived mapping keys when available",
  },
  {
    name: "migrations",
    purpose:
      "One row per repository migration, including the admitted membership digest for owned shared imports",
    notes:
      "Includes batch ID, source provider, native and GitHub checkpoints, state, pipeline step, configured target auth mode, request options, private GitLab role observations bound to the admitted GHES project and profile run, counts, timestamps, and pending background destination count observations",
  },
  {
    name: "destination_count_cooldowns",
    purpose: "Destination API rate-limit pauses for background count reads",
    notes: "Stores the next allowed request time per destination API URL across restarts",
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
      "Stores exporter identity, archive path and hash, missing Bitbucket team grants, ghe-migrator GUID, required team audit, source lock state, phase (including a shared import paused for mapping decisions), pre-unlock verification evidence, approval and unlock send claim, failure reason, and the appliance attempt and its acknowledged review stop or detached runner binding, checkpoint and inactivity receipt. Shared runner commands capture ordered membership; an administrator acknowledgement records the exact group and release with actor ID, username and time",
  },
  {
    name: "ghes_batch_grouping",
    purpose: "Grouping choice for eligible GHES batches",
    notes: "Saved with the first admitted member and retained until the last member is deleted",
  },
  {
    name: "migration_batch_items",
    purpose: "Durable batch membership",
    notes:
      "Enforces unique source and target identities per batch and records ordered shared GHES import membership and pre-upload archive check results, excluded members, and the prior checkpoint for a fresh export",
  },
  {
    name: "migration_identity_mappings",
    purpose: "Approved source-to-target identity decisions",
    notes:
      "Scoped by source origin, target API, source kind, and source identity, and by organization for team merges and mannequins; a GHES user decision applies to the whole instance. Each decision maps a user or imports a team with exported access or merges it into an existing one. A target organization can have one approval per mannequin login or node ID across source origins. Mannequin mappings added through the panel retain the configured source label. GHEC approvals retain the last reclaim status and observation time",
  },
] as const satisfies readonly DurableTableContract[];

const MIGRATE_DDL = `
  CREATE TABLE IF NOT EXISTS dry_run_exports (
    export_id TEXT PRIMARY KEY, container_name TEXT NOT NULL UNIQUE,
    source_api TEXT NOT NULL, target_id TEXT NOT NULL,
    runtime TEXT NOT NULL, volume TEXT NOT NULL, directory TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dry_run_results (
    id TEXT PRIMARY KEY, owner TEXT, selection TEXT NOT NULL, route TEXT NOT NULL,
    observations TEXT NOT NULL, mapping_evidence TEXT
  );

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
    target_counts_observed_at TEXT,
    target_counts_due_at INTEGER,
    target_counts_attempts INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    completed_at TEXT,
    elapsed_seconds REAL,
    pipeline_step TEXT,
    auth_mode TEXT CHECK (auth_mode IN ('env-app', 'env-pat')),
    request_options TEXT,
    gitlab_roles TEXT,
    source_size_kb INTEGER,
    -- Keep ownership when an operator is removed. NULL denotes unrestricted work.
    owner_user_id TEXT,
    owned_import_digest TEXT
  );

  CREATE INDEX IF NOT EXISTS migrations_target_counts_due ON migrations(target_counts_due_at)
    WHERE target_counts_due_at IS NOT NULL;

  CREATE TABLE IF NOT EXISTS destination_count_cooldowns (
    api_url TEXT PRIMARY KEY,
    until_ms INTEGER NOT NULL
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
    missing_team_grants TEXT,
    review_identities TEXT,
    archive_evidence TEXT,
    archive_approvals TEXT,
    verification_mapping_sha256 TEXT,
    verification_hold TEXT,
    verification_approval TEXT,
    verification_unlock_claimed_at TEXT,
    requires_identity_audit INTEGER NOT NULL DEFAULT 0 CHECK (requires_identity_audit IN (0,1)),
    ghes_import_id TEXT,
    slot_attempt TEXT,
    runner_binding TEXT,
    runner_context TEXT,
    runner_release TEXT,
    runner_group TEXT,
    runner_ack_receipt TEXT,
    runner_ack_actor TEXT,
    runner_ack_username TEXT,
    runner_ack_at TEXT,
    released_attempt TEXT,
    released_guid TEXT,
    released_phase TEXT,
    released_api_url TEXT,
    released_profile TEXT,
    released_start TEXT,
    release_evidence TEXT,
    released_at TEXT,
    source_was_archived INTEGER,
    failure_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (runner_ack_receipt IS NULL OR (COALESCE(length(runner_ack_actor), 0) > 0
      AND COALESCE(length(runner_ack_username), 0) > 0
      AND strftime('%Y-%m-%dT%H:%M:%fZ', runner_ack_at) IS runner_ack_at AND runner_ack_at IS NOT NULL))
  );

  CREATE TABLE IF NOT EXISTS migration_identity_mappings (
    source_origin TEXT NOT NULL DEFAULT '',
    target_api_url TEXT NOT NULL,
    target_org TEXT NOT NULL COLLATE NOCASE,
    source_kind TEXT NOT NULL,
    source_identity TEXT NOT NULL,
    source_label TEXT,
    reclaim_status TEXT,
    reclaim_checked_at TEXT,
    target_login TEXT,
    -- Team import retains the memberships and repository permissions in the archive.
    decision TEXT NOT NULL DEFAULT 'map' CHECK (
      decision = 'map' OR (decision = 'create'
        AND source_kind IN ('ghe-migrator:bitbucket-server:team', 'ghe-migrator:gitlab:team'))
    ),
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source_origin, target_api_url, target_org, source_kind, source_identity),
    -- A GHES user decision applies to the whole instance and is stored with an
    -- empty organization; a team merge or mannequin mapping names its organization.
    CHECK ((target_org = '') = (source_kind IN ('ghe-migrator:bitbucket-server', 'ghe-migrator:gitlab')))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS mannequin_login_approval
    ON migration_identity_mappings (target_api_url, target_org, source_identity COLLATE NOCASE)
    WHERE source_kind = 'mannequin-login' AND status = 'approved';
  CREATE UNIQUE INDEX IF NOT EXISTS mannequin_id_approval
    ON migration_identity_mappings (target_api_url, target_org, source_identity)
    WHERE source_kind = 'mannequin-id' AND status = 'approved';

  CREATE TABLE IF NOT EXISTS ghes_batch_grouping (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
  );
  CREATE TRIGGER IF NOT EXISTS delete_empty_batch_grouping AFTER DELETE ON migrations
    WHEN OLD.batch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM migrations WHERE batch_id = OLD.batch_id)
    BEGIN DELETE FROM ghes_batch_grouping WHERE id = OLD.batch_id; END;

  CREATE TABLE IF NOT EXISTS migration_batch_items (
    batch_id TEXT NOT NULL,
    source_org TEXT NOT NULL COLLATE NOCASE,
    source_repo TEXT NOT NULL COLLATE NOCASE,
    target_repo TEXT NOT NULL COLLATE NOCASE,
    migration_id TEXT NOT NULL UNIQUE REFERENCES migrations(id) ON DELETE CASCADE,
    import_number INTEGER,
    import_position INTEGER,
    archive_missing INTEGER CHECK (archive_missing IN (0, 1)),
    archive_problem TEXT,
    fresh_export_job_id TEXT,
    CHECK ((import_number IS NULL) = (import_position IS NULL) OR (import_number IS NOT NULL AND archive_missing IS 1)),
    UNIQUE (batch_id, import_number, import_position),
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
  CREATE INDEX IF NOT EXISTS idx_ghes_runner_ack ON ghes_import_jobs(migration_id) WHERE runner_ack_receipt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_migrations_owner ON migrations(owner_user_id, started_at DESC) WHERE owner_user_id IS NOT NULL;
`;

const retainedIdSchema = z.object({ id: z.string() }).describe("retained migration");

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
  version: 44,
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
