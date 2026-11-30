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
    notes:
      "Scoped by target API, source kind, and source identity, and by organization for team merges and mannequins; a GHES user decision applies to the whole instance. Each decision maps a user or merges a team into an existing one, or keeps a GHES user separate under a new login, and records who approved it and the evidence group a name preflight put it in",
  },
  {
    name: "ghes_identity_group_approvals",
    purpose: "Administrator approvals of GHES evidence groups",
    notes:
      "One row per group per GHES instance, and per organization for the team group; names who approved it, so later members of the group inherit its proposed decision",
  },
  {
    name: "ghes_identity_settings",
    purpose: "Per-instance GHES name preflight settings",
    notes:
      "Whether an administrator said the source and the instance share one directory, who set it, and the revision that an approval of the same-directory group must name",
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
    -- 'map' attributes to or merges into target_login; 'separate' creates a new
    -- suspended GHES user (ghe-migrator rename). ghe-migrator has no supported
    -- action that creates a conflicting team, so only a GHES user may be separate.
    decision TEXT NOT NULL DEFAULT 'map' CHECK (
      decision = 'map' OR (decision = 'separate'
        AND source_kind IN ('ghe-migrator:bitbucket-server', 'ghe-migrator:gitlab'))
    ),
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- The evidence group a GHES name preflight put this identity in and the
    -- login or slug that group proposes. Both stay NULL for an identity no
    -- preflight has seen. A proposal decides nothing until it is approved.
    evidence_group TEXT CHECK (evidence_group IS NULL OR evidence_group IN
      ('service-reserved', 'deactivated', 'same-email', 'same-directory', 'needs-review', 'teams')),
    proposed_login TEXT,
    -- The administrator who approved the decision; NULL while it is undecided.
    approved_by TEXT,
    PRIMARY KEY (target_api_url, target_org, source_kind, source_identity),
    -- A GHES user decision applies to the whole instance and is stored with an
    -- empty organization; a team merge or mannequin mapping names its organization.
    CHECK ((target_org = '') = (source_kind IN ('ghe-migrator:bitbucket-server', 'ghe-migrator:gitlab')))
  );

  CREATE TABLE IF NOT EXISTS ghes_identity_group_approvals (
    target_api_url TEXT NOT NULL,
    -- Empty for a user group, whose decisions cover the instance; the team
    -- group is approved per organization, because a merge grants access there.
    target_org TEXT NOT NULL COLLATE NOCASE,
    -- Needs review proposes nothing, so it can never be approved as a group.
    evidence_group TEXT NOT NULL CHECK (evidence_group IN
      ('service-reserved', 'deactivated', 'same-email', 'same-directory', 'teams')),
    approved_by TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY (target_api_url, target_org, evidence_group),
    CHECK ((target_org = '') = (evidence_group <> 'teams'))
  );

  CREATE TABLE IF NOT EXISTS ghes_identity_settings (
    target_api_url TEXT PRIMARY KEY,
    same_directory INTEGER NOT NULL DEFAULT 0 CHECK (same_directory IN (0, 1)),
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    -- Counts the changes of the statement. An approval of the same-directory
    -- group names the revision its review saw and is refused at any other.
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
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
  version: 14,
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
