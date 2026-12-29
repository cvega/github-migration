import { z } from "zod";
import {
  type AuthMode,
  type BatchListItem,
  type Counts,
  type EventType,
  MIGRATION_PHASES,
  type Migration,
  type MigrationEvent,
  type MigrationState,
  type PaginatedResult,
  type PaginationParams,
  type PipelineStep,
} from "$lib/migrate/types";
import {
  ALL_MIGRATION_STATES,
  CAPACITY_MIGRATION_STATES,
  EXECUTING_MIGRATION_STATES,
  migrationStatesSql,
  RESTARTABLE_MIGRATION_STATES,
} from "$lib/migration-state";
import { isTargetPlatform } from "$lib/migration-target";
import { config } from "$lib/server/core/config";
import {
  countRow,
  getDb,
  lenientNumber,
  lenientText,
  parseIdentifiedRow,
  parseRow,
  queryAggregate,
  queryAll,
  queryOne,
  storedRowId,
  storedValue,
} from "$lib/server/core/db";
import { assertMigrationSourceApiUrl } from "$lib/server/core/source-url";
import { assertPersistableSourceApiUrl } from "$lib/source/url";
import {
  getMigrationExecutor,
  getSourceProviderAdapter,
  isSourceProvider,
  SOURCE_PROVIDERS,
  supportsGroupedImports,
} from "$lib/source-provider";
import { logEntrySchema } from "../failure-log";
import {
  ACKNOWLEDGED_BATCH_MEMBERS_SQL,
  CONTRADICTORY_ROUTE_EVIDENCE_SQL,
  EVENTS_THIS_ATTEMPT_SQL,
  LOCAL_ARCHIVE_REVIEW_SQL,
  MANUAL_GHES_IMPORT_SQL,
  PRE_IMPORT_EXPORT_SQL,
  RECOVERABLE_CHECKPOINT_SQL,
  RELEASED_GHES_SLOT_SQL,
  RUNNER_RELEASE_SQL,
  MIGRATION_COLS as STORED_COLS,
  UNRESOLVED_REMOTE_WORK_SQL,
} from "./columns";
import { GHEC_WRITE_STEP_SQL, REMOTE_WRITE_STEP_SQL } from "./remote-write-steps";

export const MIGRATION_COLS = `${STORED_COLS}, owner_user_id`;

const countsSchema = z
  .object({
    commits: z.number().nonnegative(),
    branches: z.number().int().nonnegative(),
    tags: z.number().int().nonnegative(),
    issues: z.number().int().nonnegative(),
    pullRequests: z.number().int().nonnegative(),
    releases: z.number().int().nonnegative(),
  })
  .strict();

const phaseSchema = z.enum(MIGRATION_PHASES);

const snapshotSchema = z
  .object({
    timestamp: z.string(),
    migrationState: z.string(),
    failureReason: z.string(),
    migrationLogUrl: z.string(),
    warningsCount: z.number().int().nonnegative(),
    repoExists: z.boolean(),
    countsAuthoritative: z.boolean(),
    repoSize: z.number().nonnegative(),
    commits: z.number().nonnegative(),
    branches: z.number().int().nonnegative(),
    tags: z.number().int().nonnegative(),
    issues: z.number().int().nonnegative(),
    pullRequests: z.number().int().nonnegative(),
    releases: z.number().int().nonnegative(),
    phase: phaseSchema,
    elapsed: z.number().nonnegative(),
  })
  .strict();

const progressSchema = z
  .object({
    current: snapshotSchema,
    previous: snapshotSchema.nullable(),
    deltaCommits: z.number(),
    deltaBranches: z.number(),
    deltaTags: z.number(),
    deltaIssues: z.number(),
    deltaPRs: z.number(),
    deltaReleases: z.number(),
    deltaSize: z.number(),
    commitsPerMin: z.number(),
    issuesPerMin: z.number(),
  })
  .strict();

const failureDetailSchema = z
  .object({
    migrationId: z.string(),
    state: z.string(),
    failureReason: z.string(),
    elapsed: z.number().nonnegative(),
    logUrl: z.string(),
    // Keep terminal metadata readable when supplementary log entries are malformed.
    logEntries: z.unknown().transform((value) => {
      if (!Array.isArray(value)) return [];
      return value.flatMap((item) => {
        const entry = logEntrySchema.safeParse(item);
        return entry.success ? [entry.data] : [];
      });
    }),
  })
  .strict();

const eventPayloadSchemas = {
  banner: z.object({ message: z.string() }).strict(),
  step: z
    .object({
      message: z.string(),
      executorPhase: z.string().optional(),
      confirmedInactive: z.literal(true).optional(),
      counts: countsSchema.optional(),
      identityDecisions: z
        .object({
          count: z.number().int().positive(),
          names: z
            .array(
              z
                .object({
                  kind: z.enum(["user", "team"]),
                  name: z.string().min(1).max(100),
                  reserved: z.literal(true).optional(),
                })
                .strict(),
            )
            .max(200),
        })
        .strict()
        .optional(),
      postTerminal: z
        .object({
          operation: z.literal("source_archive"),
          outcome: z.enum(["succeeded", "failed", "not_attempted"]),
        })
        .strict()
        .optional(),
    })
    .strict(),
  phase_change: z.object({ from: phaseSchema, to: phaseSchema }).strict(),
  milestone: z.object({ message: z.string() }).strict(),
  snapshot: z.object({ progress: progressSchema, sourceCounts: countsSchema.nullable() }).strict(),
  complete: z
    .object({
      progress: progressSchema,
      sourceCounts: countsSchema.nullable(),
      elapsed: z.number().nonnegative(),
    })
    .strict(),
  failure: z
    .object({
      error: z.string().optional(),
      progress: progressSchema.optional(),
      detail: failureDetailSchema.optional(),
    })
    .strict(),
  restart: z
    .object({ message: z.string(), previousState: z.enum(["failed", "cancelled"]) })
    .strict(),
} satisfies Record<EventType, z.ZodType>;

function parseJson(json: string, description: string): unknown {
  try {
    return JSON.parse(json);
  } catch (cause) {
    throw new Error(`Invalid stored ${description}`, { cause });
  }
}

export function parsePersistedCounts(json: string, description = "migration counts"): Counts {
  const parsed = countsSchema.safeParse(parseJson(json, description));
  if (!parsed.success) throw new Error(`Invalid stored ${description}`, { cause: parsed.error });
  return parsed.data;
}

export function parsePersistedEventPayload(
  eventType: EventType,
  json: string,
): MigrationEvent["payload"] {
  const parsed = eventPayloadSchemas[eventType].safeParse(
    parseJson(json, `${eventType} migration event payload`),
  );
  if (!parsed.success) {
    throw new Error(`Invalid stored ${eventType} migration event payload`, { cause: parsed.error });
  }
  return parsed.data as MigrationEvent["payload"];
}

export const EXECUTABLE_PROVIDER_SQL = SOURCE_PROVIDERS.filter(
  (provider) => getMigrationExecutor(provider) !== null,
)
  .map((provider) => `'${provider}'`)
  .join(", ");

export const SEARCH_MATCH_CLAUSE = `(
	source_org LIKE $q ESCAPE '\\'
	OR source_repo LIKE $q ESCAPE '\\'
	OR target_org LIKE $q ESCAPE '\\'
	OR target_repo LIKE $q ESCAPE '\\'
	OR github_migration_id LIKE $q ESCAPE '\\'
	OR id LIKE $q ESCAPE '\\'
	OR failure_reason LIKE $q ESCAPE '\\'
)`;

export function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

const AUTH_MODES = ["env-app", "env-pat"] as const satisfies AuthMode[];

const requiredText = (column: string) => z.string({ error: `missing ${column}` });
const knownValue = <T>(column: string, isKnown: (value: unknown) => value is T) =>
  z.custom<T>(isKnown, { error: `invalid ${column}` });

/**
 * One stored migration row. Columns are listed in the order they are checked,
 * so the first failure reported is the same one the dashboard has always named.
 */
const migrationRowSchema = z.object({
  id: requiredText("id"),
  source_api_url: requiredText("source_api_url"),
  source_provider: knownValue("source_provider", isSourceProvider),
  target_profile_id: requiredText("target_profile_id"),
  target_platform: knownValue("target_platform", isTargetPlatform),
  target_api_url: requiredText("target_api_url"),
  source_org: requiredText("source_org"),
  source_repo: requiredText("source_repo"),
  target_org: requiredText("target_org"),
  target_repo: requiredText("target_repo"),
  state: z.enum(ALL_MIGRATION_STATES, {
    error: (issue) => `invalid state "${String(issue.input)}"`,
  }),
  started_at: requiredText("started_at"),
  warnings_count: z.custom<number>((value) => typeof value === "number", {
    error: "invalid warnings_count",
  }),
  // Optional columns read as absent when they hold an unusable value, as they always have.
  owner_user_id: z.string().optional().catch(undefined),
  batch_id: lenientText,
  github_migration_id: lenientText,
  failure_reason: lenientText,
  migration_log_url: lenientText,
  source_counts: lenientText,
  target_counts: lenientText,
  target_counts_observed_at: lenientText,
  source_size_kb: lenientNumber,
  completed_at: lenientText,
  elapsed_seconds: lenientNumber,
  auth_mode: z.enum(AUTH_MODES).nullable().catch(null),
  request_options: lenientText,
});

type StoredMigration = z.output<typeof migrationRowSchema>;

function toMigration(stored: StoredMigration): Migration {
  const id = stored.id;
  return {
    id,
    ...(stored.owner_user_id !== undefined && { ownerUserId: stored.owner_user_id }),
    batchId: stored.batch_id,
    githubMigrationId: stored.github_migration_id,
    sourceProvider: stored.source_provider,
    sourceApiUrl: stored.source_api_url,
    targetProfileId: stored.target_profile_id,
    targetPlatform: stored.target_platform,
    targetApiUrl: stored.target_api_url,
    sourceOrg: stored.source_org,
    sourceRepo: stored.source_repo,
    targetOrg: stored.target_org,
    targetRepo: stored.target_repo,
    state: stored.state,
    failureReason: stored.failure_reason,
    migrationLogUrl: stored.migration_log_url,
    warningsCount: stored.warnings_count,
    sourceCounts:
      stored.source_counts === null
        ? null
        : parsePersistedCounts(stored.source_counts, `migration ${id} source counts`),
    targetCounts:
      stored.target_counts === null
        ? null
        : parsePersistedCounts(stored.target_counts, `migration ${id} target counts`),
    ...(stored.target_counts_observed_at && {
      targetCountsObservedAt: stored.target_counts_observed_at,
    }),
    sourceSizeKb: stored.source_size_kb,
    startedAt: stored.started_at,
    completedAt: stored.completed_at,
    elapsedSeconds: stored.elapsed_seconds,
    authMode: stored.auth_mode,
    requestOptions: stored.request_options,
  };
}

export function rowToMigration(row: unknown): Migration {
  return toMigration(parseIdentifiedRow(migrationRowSchema, row, "migration"));
}

function* readableMigrations(rows: Iterable<unknown>, onUnreadable?: (id: string) => void) {
  for (const row of rows) {
    let migration: Migration;
    try {
      migration = rowToMigration(row);
    } catch {
      onUnreadable?.(storedRowId(row));
      continue;
    }
    yield migration;
  }
}

export function rowsToMigrations(
  rows: Iterable<unknown>,
  onUnreadable?: (id: string) => void,
): Migration[] {
  return Array.from(readableMigrations(rows, onUnreadable));
}

const storedProviderSchema = z.object({ source_provider: z.unknown() });

/** Rows from a provider this build does not support are hidden rather than unreadable. */
function migrationFromKnownProvider(row: unknown): Migration | null {
  if (!row || !isSourceProvider(storedProviderSchema.safeParse(row).data?.source_provider)) {
    return null;
  }
  return rowToMigration(row);
}

function insertBatchGrouping(migration: Migration, groupRepositories: boolean) {
  if (
    !supportsGroupedImports(
      migration.sourceProvider,
      migration.targetPlatform,
      migration.sourceApiUrl,
    )
  )
    return;
  getDb()
    .query(`INSERT INTO ghes_batch_grouping (id, enabled) VALUES (?, ?)
    ON CONFLICT (id) DO NOTHING`)
    .run(migration.batchId, Number(groupRepositories));
}

export type RoleSnapshot = (migration: Migration, ownedRun?: string) => string;

export function insertMigration(
  migration: Migration,
  groupRepositories = true,
  roles?: string,
): void {
  assertMigrationSourceApiUrl(migration.sourceApiUrl, migration.sourceProvider);
  const targetProfileId = migration.targetProfileId || "ghec";
  const targetPlatform = migration.targetPlatform || "ghec";
  const targetApiUrl = migration.targetApiUrl || config.targets.ghec.apiUrl();
  assertPersistableSourceApiUrl(targetApiUrl);
  getDb().transaction(() => {
    getDb()
      .prepare(
        `INSERT INTO migrations (id, batch_id, github_migration_id, source_provider, source_api_url,
					target_profile_id, target_platform, target_api_url, source_org, source_repo,
					target_org, target_repo, state, started_at, source_counts, target_counts,
					auth_mode, request_options, owner_user_id, gitlab_roles)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        migration.id,
        migration.batchId,
        migration.githubMigrationId,
        migration.sourceProvider ?? "github",
        migration.sourceApiUrl,
        targetProfileId,
        targetPlatform,
        targetApiUrl,
        migration.sourceOrg,
        migration.sourceRepo,
        migration.targetOrg,
        migration.targetRepo,
        migration.state,
        migration.startedAt,
        migration.sourceCounts ? JSON.stringify(migration.sourceCounts) : null,
        migration.targetCounts ? JSON.stringify(migration.targetCounts) : null,
        migration.authMode,
        migration.requestOptions,
        migration.ownerUserId ?? null,
        roles ?? null,
      );
    if (migration.batchId) {
      insertBatchGrouping(migration, groupRepositories);
      getDb()
        .prepare(
          `INSERT INTO migration_batch_items
						 (batch_id, source_org, source_repo, target_repo, migration_id)
					 VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          migration.batchId,
          migration.sourceOrg,
          migration.sourceRepo,
          migration.targetRepo,
          migration.id,
        );
    }
  })();
}

export function getBatchMigrationByItem(
  batchId: string,
  sourceOrg: string,
  sourceRepo: string,
  targetRepo: string,
): Migration | null {
  const row = getDb()
    .prepare(
      `SELECT ${MIGRATION_COLS} FROM migrations
			 WHERE id = (
				 SELECT migration_id FROM migration_batch_items
				 WHERE batch_id = ? AND source_org = ? AND source_repo = ? AND target_repo = ?
			 )`,
    )
    .get(batchId, sourceOrg, sourceRepo, targetRepo);
  return migrationFromKnownProvider(row);
}

export function updateMigrationState(
  id: string,
  state: MigrationState,
  extra?: {
    githubMigrationId?: string;
    failureReason?: string;
    migrationLogUrl?: string;
    warningsCount?: number;
    sourceCounts?: Counts;
    targetCounts?: Counts | null;
    completedAt?: string;
    elapsedSeconds?: number;
  },
  preserveCancellation = false,
): boolean {
  const result = getDb()
    .prepare(
      `UPDATE migrations SET
				state = $state,
				github_migration_id = COALESCE($github_migration_id, github_migration_id),
				failure_reason = COALESCE($failure_reason, failure_reason),
				migration_log_url = COALESCE($migration_log_url, migration_log_url),
				warnings_count = COALESCE($warnings_count, warnings_count),
				source_counts = COALESCE($source_counts, source_counts),
				target_counts = CASE WHEN $set_target_counts THEN $target_counts ELSE target_counts END,
				completed_at = COALESCE($completed_at, completed_at),
				elapsed_seconds = COALESCE($elapsed_seconds, elapsed_seconds)
			 WHERE id = $id AND ($preserve_cancellation = 0 OR state <> 'cancelling')`,
    )
    .run({
      $id: id,
      $state: state,
      $github_migration_id: extra?.githubMigrationId ?? null,
      $failure_reason: extra?.failureReason ?? null,
      $migration_log_url: extra?.migrationLogUrl ?? null,
      $warnings_count: extra?.warningsCount ?? null,
      $source_counts: extra?.sourceCounts ? JSON.stringify(extra.sourceCounts) : null,
      $target_counts: extra?.targetCounts ? JSON.stringify(extra.targetCounts) : null,
      $set_target_counts: extra?.targetCounts !== undefined ? 1 : 0,
      $completed_at: extra?.completedAt ?? null,
      $elapsed_seconds: extra?.elapsedSeconds ?? null,
      $preserve_cancellation: preserveCancellation ? 1 : 0,
    });
  return !(result.changes === 0 && preserveCancellation);
}

export function claimMigrationCancellation(id: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE migrations SET state = 'cancelling'
			 WHERE id = ? AND state IN (${migrationStatesSql(EXECUTING_MIGRATION_STATES)})`,
    )
    .run(id);
  return result.changes === 1;
}

export function claimQueuedMigrationCancellation(id: string): boolean {
  const result = getDb()
    .prepare(
      `UPDATE migrations SET state = 'cancelled', completed_at = $completed_at
			 WHERE id = $id AND state = 'queued'`,
    )
    .run({ $id: id, $completed_at: new Date().toISOString() });
  return result.changes === 1;
}

export function updateCheckpoint(
  id: string,
  step: PipelineStep,
  extras?: { authMode?: AuthMode; githubMigrationId?: string },
): void {
  getDb()
    .prepare(
      `UPDATE migrations SET
				pipeline_step = $step,
				auth_mode = COALESCE($auth_mode, auth_mode),
				github_migration_id = COALESCE($github_migration_id, github_migration_id)
			 WHERE id = $id`,
    )
    .run({
      $id: id,
      $step: step,
      $auth_mode: extras?.authMode ?? null,
      $github_migration_id: extras?.githubMigrationId ?? null,
    });
}

export function updateSourceExportCheckpoint(
  id: string,
  step: "source_export" | "source_export_ready",
  sourceExportId: string,
): void {
  if (!/^[1-9]\d*$/.test(sourceExportId)) {
    throw new TypeError("Bitbucket source export ID must be a positive integer");
  }
  getDb()
    .prepare(
      `UPDATE migrations SET pipeline_step = $step, source_export_id = $source_export_id
			 WHERE id = $id`,
    )
    .run({ $id: id, $step: step, $source_export_id: sourceExportId });
}

export function updateGitLabExportCheckpoint(
  id: string,
  step: "source_export" | "source_export_ready",
): void {
  getDb()
    .prepare(
      `UPDATE migrations SET pipeline_step = $step, source_export_id = 'gitlab'
			 WHERE id = $id`,
    )
    .run({ $id: id, $step: step });
}

const sourceExportIdRow = z
  .object({ source_export_id: z.string().nullable() })
  .describe("migration source export");

export function getResumableSourceExportId(id: string): string | null {
  return (
    queryOne(
      getDb().query(
        `SELECT source_export_id FROM migrations WHERE id = ? AND ${PRE_IMPORT_EXPORT_SQL}`,
      ),
      sourceExportIdRow,
      id,
    )?.source_export_id ?? null
  );
}

export function hasUnresolvedRemoteWork(id: string): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM migrations WHERE id = ? AND ${UNRESOLVED_REMOTE_WORK_SQL}`)
    .get(id);
}

export function updateMigrationSourceSize(id: string, sizeKb: number): void {
  getDb()
    .prepare("UPDATE migrations SET source_size_kb = $source_size_kb WHERE id = $id")
    .run({ $id: id, $source_size_kb: sizeKb });
}

// Every selected column holds some SQLite value, so the attempt can always be
// matched for quarantine even when its migration columns are unreadable.
const dispatchAttemptRow = z
  .object({ record_id: storedValue, state: storedValue, started_at: storedValue })
  .describe("migration dispatch attempt");

// Quarantine only the selected attempt. The job, checkpoints and original
// unreadable data remain available for inspection.
function readDispatchCandidate(row: unknown): Migration | null {
  try {
    return rowToMigration(row);
  } catch {
    const attempt = parseRow(dispatchAttemptRow, row);
    getDb()
      .query(`UPDATE migrations
      SET state = CASE WHEN state != 'queued' OR ${UNRESOLVED_REMOTE_WORK_SQL}
            THEN 'reconciliation_required' ELSE 'failed' END,
          failure_reason = 'Stored migration data is unreadable', completed_at = ?
      WHERE rowid = ? AND state = ? AND started_at IS ?`)
      .run(new Date().toISOString(), attempt.record_id, attempt.state, attempt.started_at);
    return null;
  }
}

export function getRecoverableMigrations(): Migration[] {
  const rows = getDb()
    .prepare(
      `SELECT rowid AS record_id, ${MIGRATION_COLS} FROM migrations
			 WHERE state IN (${migrationStatesSql(EXECUTING_MIGRATION_STATES)})
				 AND auth_mode IN ('env-app', 'env-pat')
				 AND ${RECOVERABLE_CHECKPOINT_SQL}
				 AND id NOT LIKE 'seed-%'
			 ORDER BY started_at ASC`,
    )
    .all();
  return rows.map(readDispatchCandidate).filter((migration) => migration !== null);
}

export function getQueuedEnvMigrations(): Migration[] {
  const rows = getDb()
    .prepare(
      `SELECT rowid AS record_id, ${MIGRATION_COLS} FROM migrations
			 WHERE state = 'queued' AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_number IS NOT NULL)
				 AND auth_mode IN ('env-app', 'env-pat')
				 AND id NOT LIKE 'seed-%'
			 ORDER BY started_at ASC`,
    )
    .all();
  return rows.map(readDispatchCandidate).filter((migration) => migration !== null);
}

export function resetMigration(
  id: string,
  newState: "pending" | "queued",
  authMode: AuthMode,
  requestOptions: string,
): boolean {
  const now = new Date().toISOString();
  const result = getDb()
    .prepare(
      `UPDATE migrations SET
				state = ?, github_migration_id = NULL, failure_reason = NULL,
				migration_log_url = NULL, warnings_count = 0, source_counts = NULL,
				target_counts = NULL, target_counts_observed_at = NULL, target_counts_due_at = NULL,
      target_counts_attempts = 0, started_at = ?, completed_at = NULL,
				elapsed_seconds = NULL, pipeline_step = NULL, source_export_id = NULL,
				auth_mode = ?, request_options = ?
			 WHERE id = ? AND state IN (${migrationStatesSql(RESTARTABLE_MIGRATION_STATES)})`,
    )
    .run(newState, now, authMode, requestOptions, id);
  return result.changes === 1;
}

export function getMigration(id: string): Migration | null {
  return migrationFromKnownProvider(
    getDb().prepare(`SELECT ${MIGRATION_COLS} FROM migrations WHERE id = ?`).get(id),
  );
}

export function getOwnedMigration(ownerUserId: string, id: string): Migration | null {
  const row = getDb()
    .query(`SELECT ${MIGRATION_COLS} FROM migrations WHERE owner_user_id = ? AND id = ?`)
    .get(ownerUserId, id);
  return row ? rowToMigration(row) : null;
}

export function hasMigrationHistory(): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM migrations WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL}) LIMIT 1`)
    .get();
}

export function listMigrationsPaginated(params: PaginationParams): PaginatedResult<Migration> {
  const offset = (params.page - 1) * params.limit;
  const { count: total } = queryAggregate(
    getDb().prepare(
      `SELECT COUNT(*) AS count FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL})`,
    ),
    countRow,
  );
  const rows = getDb()
    .prepare(
      `SELECT ${MIGRATION_COLS} FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(params.limit, offset);
  return {
    data: rowsToMigrations(rows),
    total,
    page: params.page,
    limit: params.limit,
    totalPages: Math.ceil(total / params.limit),
  };
}

export function searchMigrationsPaginated(
  params: PaginationParams & { q: string },
): PaginatedResult<Migration> {
  const offset = (params.page - 1) * params.limit;
  const like = likePattern(params.q);
  const { count: total } = queryAggregate(
    getDb().prepare(
      `SELECT COUNT(*) AS count FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL}) AND ${SEARCH_MATCH_CLAUSE}`,
    ),
    countRow,
    { $q: like },
  );
  const rows = getDb()
    .prepare(
      `SELECT ${MIGRATION_COLS} FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL}) AND ${SEARCH_MATCH_CLAUSE}
			 ORDER BY started_at DESC, id DESC LIMIT $limit OFFSET $offset`,
    )
    .all({ $q: like, $limit: params.limit, $offset: offset });
  return {
    data: rowsToMigrations(rows),
    total,
    page: params.page,
    limit: params.limit,
    totalPages: Math.ceil(total / params.limit),
  };
}

const blockingImportRow = z.object({ id: z.string() }).describe("GHES queue blocker");

const UNRECONCILED_GHES_IMPORT = `SELECT migrations.id FROM migrations
  JOIN ghes_import_jobs job ON job.migration_id = migrations.id
  WHERE migrations.state = 'reconciliation_required'
    AND CASE WHEN job.runner_binding IS NOT NULL THEN NOT ${RUNNER_RELEASE_SQL}
    ELSE (job.phase IN ('mapping', 'mapping_review', 'importing', 'auditing', 'unlocking', 'restoring_grants')
      OR ((job.ghes_import_id IS NULL OR job.runner_context IS NOT NULL) AND job.phase = 'preparing'))
    AND NOT ${RELEASED_GHES_SLOT_SQL} END`;

export function ghesQueueBlockers(
  migration: Pick<Migration, "targetPlatform" | "state">,
): string[] {
  if (migration.targetPlatform !== "ghes" || migration.state !== "queued") return [];
  return queryAll(getDb().query(UNRECONCILED_GHES_IMPORT), blockingImportRow).map((row) => row.id);
}

/** Fresh attempts cannot consume prior remote work. An explicit GHES restart
 * retains the appliance job for the executor's phase-specific continuation. */
export function hasUnexpectedDispatchCheckpoint(
  id: string,
  entry: "queue" | "recovery" | "restart",
): boolean {
  if (
    getDb()
      .query("SELECT 1 FROM ghes_import_jobs WHERE migration_id = ? AND runner_binding IS NOT NULL")
      .get(id)
  )
    return true;
  if (entry === "restart")
    return !!getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND target_platform = 'ghec'
        AND ${GHEC_WRITE_STEP_SQL} AND NOT ${HAS_INACTIVE_CONFIRMATION}`)
      .get(id);
  if (entry === "recovery")
    return !!getDb()
      .query(
        `SELECT 1 FROM migrations WHERE id = ? AND ${UNRESOLVED_REMOTE_WORK_SQL} AND NOT ${RECOVERABLE_CHECKPOINT_SQL}`,
      )
      .get(id);
  return !!getDb()
    .query(`SELECT 1 FROM migrations WHERE id = ? AND NOT ${LOCAL_ARCHIVE_REVIEW_SQL} AND (
    github_migration_id IS NOT NULL OR source_export_id IS NOT NULL OR ${REMOTE_WRITE_STEP_SQL}
    OR (EXISTS (SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id)
      AND (target_platform != 'ghes' OR NOT EXISTS (
        SELECT 1 FROM events WHERE migration_id = migrations.id AND event_type = 'restart'
      ))))`)
    .get(id);
}

/** Whether a migration holds a saved remote ID or checkpoint that a fresh start would discard. */
export function hasSavedRemoteWork(id: string): boolean {
  return (
    getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND (github_migration_id IS NOT NULL
        OR source_export_id IS NOT NULL
        OR (${REMOTE_WRITE_STEP_SQL} AND NOT ${HAS_INACTIVE_CONFIRMATION})
        OR EXISTS (SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id))`)
      .get(id) !== null
  );
}

/** A local dispatch refusal cannot settle work already accepted by a provider. */
export function undispatchedState(id: string) {
  return hasSavedRemoteWork(id) ? "reconciliation_required" : "failed";
}

/** Whether a migration's saved options or checkpoints contradict its admitted route. */
export function hasContradictoryRouteEvidence(id: string): boolean {
  return (
    getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND ${CONTRADICTORY_ROUTE_EVIDENCE_SQL}`)
      .get(id) !== null
  );
}

export function hasUnreconciledGhesImport(id?: string): boolean {
  if (id === undefined) return !!getDb().prepare(`${UNRECONCILED_GHES_IMPORT} LIMIT 1`).get();
  return !!getDb().prepare(`${UNRECONCILED_GHES_IMPORT} AND migrations.id = ? LIMIT 1`).get(id);
}

const ACTIVE_GHES = `SELECT id FROM migrations WHERE target_platform = 'ghes'
  AND state IN (${migrationStatesSql(CAPACITY_MIGRATION_STATES)})`;

export function persistedGhesBlocker() {
  const db = getDb();
  const uncertain = queryOne(db.query(`${UNRECONCILED_GHES_IMPORT} LIMIT 1`), blockingImportRow);
  if (uncertain) return { id: uncertain.id, reason: "unconfirmed" as const };
  const active = queryOne(db.query(`${ACTIVE_GHES} LIMIT 1`), blockingImportRow);
  return active && { id: active.id, reason: "active" as const };
}

export function isGhesSlotHeld(): boolean {
  return !!getDb()
    .prepare(`${ACTIVE_GHES}
      UNION ALL ${UNRECONCILED_GHES_IMPORT} LIMIT 1`)
    .get();
}

// resetMigration refreshes started_at. Use the durable restart event rather than FIFO
// to keep untouched siblings behind a failed row that is itself waiting for a slot.
const RETRYING_FAILURE = `NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_number IS NOT NULL) AND (SELECT CASE WHEN json_valid(e.payload)
    THEN json_extract(e.payload, '$.previousState') = 'failed' END
    FROM events e WHERE e.migration_id = migrations.id AND e.event_type = 'restart'
    ORDER BY e.id DESC LIMIT 1)`;

export function requiresManualImportReview(id: string): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM migrations WHERE id = ? AND ${MANUAL_GHES_IMPORT_SQL}`)
    .get(id);
}

// Confirmation releases the batch only for an attempt that cannot be restarted.
const HAS_INACTIVE_CONFIRMATION = `EXISTS (
    SELECT 1 FROM events e WHERE ${EVENTS_THIS_ATTEMPT_SQL}
    AND CASE WHEN json_valid(e.payload) THEN json_type(e.payload, '$.confirmedInactive') = 'true' END)`;

// Unmapped identities are a known pre-import stop. Other imports can use the appliance.
const GROUP_MAPPING_REVIEW = `EXISTS (SELECT 1 FROM migration_batch_items member
  JOIN migration_batch_items leader ON (leader.batch_id, leader.import_number) = (member.batch_id, member.import_number)
    AND leader.import_position = 0
  JOIN ghes_import_jobs job ON job.migration_id = leader.migration_id AND job.phase IN ('mapping_review','archive_review')
  WHERE member.migration_id = migrations.id AND job.runner_binding IS NULL)`;
const BLOCKS_BATCH = `((state = 'reconciliation_required' AND NOT ${GROUP_MAPPING_REVIEW}
  AND id NOT IN (${ACKNOWLEDGED_BATCH_MEMBERS_SQL})) OR (state = 'failed' AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_number IS NOT NULL) AND NOT (
  ${MANUAL_GHES_IMPORT_SQL} AND ${HAS_INACTIVE_CONFIRMATION})))`;

export function markMigrationReviewed(id: string): boolean {
  return (
    getDb()
      .prepare(`UPDATE migrations SET state = 'failed' WHERE id = ? AND NOT EXISTS (
        SELECT 1 FROM ghes_import_jobs job WHERE job.migration_id = migrations.id AND job.runner_binding IS NOT NULL
      ) AND (
      state = 'reconciliation_required' OR (
        state = 'failed' AND source_provider = 'bitbucket-server' AND ${MANUAL_GHES_IMPORT_SQL}
        AND NOT ${HAS_INACTIVE_CONFIRMATION}
      ))`)
      .run(id).changes === 1
  );
}

const serializedGhesProviders = SOURCE_PROVIDERS.filter((provider) => {
  const route = getSourceProviderAdapter(provider).ghes;
  return route.status === "supported" && route.serializesBatches;
});
const SERIALIZED_GHES_PROVIDER_SQL = serializedGhesProviders
  .map((provider) => `'${provider}'`)
  .join(", ");

// A queued retry changes the order within the batch. Only these stops hold the entire batch.
export function hasBatchAdmissionHold(
  batch: Pick<BatchListItem, "id" | "sourceProvider" | "targetPlatform">,
): boolean {
  if (batch.targetPlatform !== "ghes" || !serializedGhesProviders.includes(batch.sourceProvider))
    return false;
  return !!getDb()
    .query(`SELECT 1 FROM migrations WHERE batch_id = ? AND ${BLOCKS_BATCH} LIMIT 1`)
    .get(batch.id);
}

export function isBatchAdmissionBlocked(
  migration: Pick<Migration, "id" | "batchId" | "sourceProvider" | "targetPlatform" | "state">,
): boolean {
  if (
    migration.batchId === null ||
    migration.targetPlatform !== "ghes" ||
    !serializedGhesProviders.includes(migration.sourceProvider)
  )
    return false;
  return !!getDb()
    .prepare(`SELECT 1 FROM migrations WHERE batch_id = $batch AND id != $id
    AND (${BLOCKS_BATCH} OR (state = 'queued' AND NOT $retry AND ${RETRYING_FAILURE})) LIMIT 1`)
    .get({
      $batch: migration.batchId,
      $id: migration.id,
      $retry: Number(migration.state === "failed"),
    });
}

// Packed order can differ from repository admission order.
// Only fully queued imports compete for the appliance. A cancelled member cannot
// strand later imports, and plan order wins within the oldest runnable batch.
const READY_IMPORTS = `SELECT item.batch_id, item.import_number, MAX(CASE WHEN import_position = 0 THEN migration_id END) AS leader
  FROM migration_batch_items item JOIN migrations ON id = migration_id
  WHERE import_position IS NOT NULL GROUP BY item.batch_id, item.import_number HAVING MIN(state = 'queued')`;

export function getNextQueuedMigration(
  skipGhes = false,
  groupedOnly = false,
): { migration: Migration | null; id: string } | null {
  const row = getDb()
    .prepare(
      `WITH ${groupedOnly ? `ready_imports AS MATERIALIZED (${READY_IMPORTS}),` : ""} retries AS MATERIALIZED (
         SELECT id, batch_id FROM migrations WHERE batch_id IS NOT NULL AND state = 'queued'
           AND ${RETRYING_FAILURE}
       )
       SELECT rowid AS record_id, ${MIGRATION_COLS} FROM migrations
			 WHERE state = 'queued' AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 ${groupedOnly ? `AND id IN (SELECT leader FROM ready_imports WHERE import_number = (SELECT MIN(r.import_number) FROM ready_imports r WHERE r.batch_id = ready_imports.batch_id))` : "AND NOT EXISTS (SELECT 1 FROM migration_batch_items WHERE migration_id = migrations.id AND import_number IS NOT NULL)"}
       ${skipGhes ? "AND target_platform != 'ghes'" : ""}
			 AND NOT (batch_id IS NOT NULL AND source_provider IN (${SERIALIZED_GHES_PROVIDER_SQL})
			   AND target_platform = 'ghes'
			   AND (batch_id IN (SELECT batch_id FROM migrations WHERE batch_id IS NOT NULL AND ${BLOCKS_BATCH})
			     OR (batch_id IN (SELECT batch_id FROM retries) AND id NOT IN (SELECT id FROM retries))))
			 ORDER BY started_at ASC, id ASC LIMIT 1`,
    )
    .get();
  return row ? { id: storedRowId(row), migration: readDispatchCandidate(row) } : null;
}
