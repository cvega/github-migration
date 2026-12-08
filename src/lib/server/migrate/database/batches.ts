import { z } from "zod";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type {
  BatchListItem,
  BatchSummary,
  Migration,
  PaginatedResult,
  PaginationParams,
} from "$lib/migrate/types";
import { CANCELLABLE_MIGRATION_STATES, migrationStatesSql } from "$lib/migration-state";
import { isTargetPlatform, supportsMigrationTarget } from "$lib/migration-target";
import {
  countRow,
  getDb,
  InvalidRowError,
  queryAggregate,
  queryAll,
  queryEach,
  storedNumber,
} from "$lib/server/core/db";
import { getSourceProviderAdapter, isSourceProvider } from "$lib/source-provider";
import type { TargetPlatform } from "$lib/target-platform";
import {
  CONTRADICTORY_ROUTE_EVIDENCE_SQL,
  EXCLUDED_GROUP_MEMBER_SQL,
  MANUAL_GHES_IMPORT_SQL,
} from "./columns";
import {
  EXECUTABLE_PROVIDER_SQL,
  likePattern,
  MIGRATION_COLS,
  rowsToMigrations,
  SEARCH_MATCH_CLAUSE,
} from "./migrations";

export const BATCH_AGG_COLS = `
	batch_id,
  (SELECT enabled FROM ghes_batch_grouping WHERE id = batch_id) AS group_repositories,
	COUNT(*) AS total,
	SUM(CASE WHEN state = 'queued' THEN 1 ELSE 0 END) AS queued,
	SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
	SUM(CASE WHEN state = 'running' THEN 1 ELSE 0 END) AS running,
	SUM(CASE WHEN state = 'cancelling' THEN 1 ELSE 0 END) AS cancelling,
	SUM(CASE WHEN state = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
	SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed,
	SUM(CASE WHEN state = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
	SUM(CASE WHEN state = 'reconciliation_required' THEN 1 ELSE 0 END) AS reconciliation_required,
	MIN(started_at) AS started_at,
	MIN(source_provider) AS source_provider,
	MIN(source_api_url) AS source_api_url,
	MIN(target_platform) AS target_platform,
	COUNT(DISTINCT source_provider || '|' || source_api_url || '|' || target_platform) AS route_count`;

const batchProviderRow = z.object({ batch_id: z.unknown(), source_provider: z.unknown() });
const batchPathRow = z.object({
  source_api_url: z.string(),
  target_platform: z.custom<TargetPlatform>(isTargetPlatform),
});
const batchCountsRow = z.object({
  batch_id: z.string(),
  group_repositories: z.union([z.literal(0), z.literal(1)]).nullable(),
  route_count: storedNumber,
  total: storedNumber,
  queued: storedNumber,
  pending: storedNumber,
  running: storedNumber,
  cancelling: storedNumber,
  succeeded: storedNumber,
  failed: storedNumber,
  cancelled: storedNumber,
  reconciliation_required: storedNumber,
  started_at: z.string(),
});

function parseBatchPart<T>(row: unknown, schema: z.ZodType<T>, batchId: string, problem: string) {
  const parsed = schema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new InvalidRowError(`Invalid batch row ${batchId}: ${problem}`, { cause: parsed.error });
}

/** The provider is checked first, then the route, so each names the problem it always has. */
export function rowToBatchListItem(row: unknown): BatchListItem {
  const identity = batchProviderRow.safeParse(row).data;
  const batchId = String(identity?.batch_id);
  if (!isSourceProvider(identity?.source_provider)) {
    throw new InvalidRowError(`Invalid batch row ${batchId}: invalid source provider`);
  }
  const path = parseBatchPart(row, batchPathRow, batchId, "invalid migration path");
  const batch = parseBatchPart(row, batchCountsRow, batchId, "invalid member counts");
  return {
    id: batch.batch_id,
    ...(batch.group_repositories !== null && { groupRepositories: batch.group_repositories === 1 }),
    sourceProvider: identity.source_provider,
    sourceApiUrl: path.source_api_url,
    targetPlatform: path.target_platform,
    mixedRoute: batch.route_count > 1,
    totalCount: batch.total,
    queuedCount: batch.queued,
    pendingCount: batch.pending,
    runningCount: batch.running,
    cancellingCount: batch.cancelling,
    succeededCount: batch.succeeded,
    failedCount: batch.failed,
    cancelledCount: batch.cancelled,
    reconciliationRequiredCount: batch.reconciliation_required,
    startedAt: batch.started_at,
  };
}

const sourceProviderValueRow = z
  .object({ source_provider: z.string() })
  .describe("batch source provider");
const savedRequestOptionsRow = z
  .object({ request_options: z.string() })
  .describe("batch request options");
const restartableRouteRow = z
  .object({ source_provider: z.string(), target_platform: z.string(), count: storedNumber })
  .describe("restartable batch route");
const batchItemKeyRow = z
  .object({ source_org: z.string(), source_repo: z.string(), target_repo: z.string() })
  .describe("batch item key");

const RESTART_CANDIDATE = `state IN ('failed', 'cancelled') AND NOT ${MANUAL_GHES_IMPORT_SQL} AND NOT ${EXCLUDED_GROUP_MEMBER_SQL}`;

export function getBatchMigrations(
  batchId: string,
  action?: "restart" | "cancel",
  onUnreadable?: (id: string) => void,
): Migration[] {
  const filter =
    action === "restart"
      ? `AND ${RESTART_CANDIDATE}`
      : action === "cancel"
        ? `AND state IN (${migrationStatesSql(CANCELLABLE_MIGRATION_STATES)})`
        : "";
  const rows = getDb()
    .prepare(
      `SELECT ${MIGRATION_COLS} FROM migrations
			 WHERE batch_id = ? AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
       ${filter}
			 ORDER BY source_repo ASC`,
    )
    .all(batchId);
  return rowsToMigrations(rows, onUnreadable);
}

export function getBatchSourceProviderValues(batchId: string): string[] {
  const rows = queryAll(
    getDb().prepare("SELECT DISTINCT source_provider FROM migrations WHERE batch_id = ?"),
    sourceProviderValueRow,
    batchId,
  );
  return rows.map((row) => row.source_provider);
}

export function getRestartableBatchSourceProviderValues(batchId: string): string[] {
  const rows = queryAll(
    getDb().prepare(
      `SELECT DISTINCT source_provider FROM migrations WHERE batch_id = ? AND ${RESTART_CANDIDATE}`,
    ),
    sourceProviderValueRow,
    batchId,
  );
  return rows.map((row) => row.source_provider);
}

export function batchRestartTarget(batchId: string) {
  const targets = queryAll(
    getDb().query(`SELECT DISTINCT target_profile_id AS id, target_api_url AS apiUrl
      FROM migrations WHERE batch_id = ? AND ${RESTART_CANDIDATE} LIMIT 2`),
    z.object({ id: z.string(), apiUrl: z.string() }).describe("batch restart target"),
    batchId,
  );
  return targets.length === 1 ? targets[0] : null;
}

export function batchHasSavedTlsOverride(batchId: string): boolean {
  const rows = queryEach(
    getDb().query(`SELECT request_options FROM migrations
    WHERE batch_id = ? AND source_provider = 'github' AND target_platform = 'ghec'
    AND state IN ('failed', 'cancelled') AND request_options IS NOT NULL`),
    savedRequestOptionsRow,
    batchId,
  );
  for (const row of rows) {
    if (tryParsePersistedRequestOptions(row.request_options)?.noSslVerify) return true;
  }
  return false;
}

export function getRestartableBatchCount(batchId: string): number {
  const routes = queryAll(
    getDb().query(`SELECT source_provider, target_platform,
      count(*) AS count FROM migrations WHERE batch_id = ? AND ${RESTART_CANDIDATE}
      AND NOT ${CONTRADICTORY_ROUTE_EVIDENCE_SQL} GROUP BY source_provider, target_platform`),
    restartableRouteRow,
    batchId,
  );
  return routes.reduce((total, row) => {
    const sourceProvider = row.source_provider;
    const targetPlatform = row.target_platform;
    return isSourceProvider(sourceProvider) &&
      isTargetPlatform(targetPlatform) &&
      getSourceProviderAdapter(sourceProvider).capabilities.restart &&
      supportsMigrationTarget(sourceProvider, targetPlatform)
      ? total + row.count
      : total;
  }, 0);
}

export function getBatchMigrationsPaginated(
  batchId: string,
  params: PaginationParams,
): PaginatedResult<Migration> {
  const { page, limit } = params;
  const offset = (page - 1) * limit;
  const { count: total } = queryAggregate(
    getDb().prepare(
      `SELECT COUNT(*) AS count FROM migrations
			 WHERE batch_id = ? AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})`,
    ),
    countRow,
    batchId,
  );
  const rows = getDb()
    .prepare(
      `SELECT ${MIGRATION_COLS} FROM migrations
			 WHERE batch_id = ? AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 ORDER BY source_repo ASC, id ASC LIMIT ? OFFSET ?`,
    )
    .all(batchId, limit, offset);
  return {
    data: rowsToMigrations(rows),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

export function getBatchItemKeys(batchId: string): Set<string> {
  const keys = new Set<string>();
  const rows = queryEach(
    getDb().query(
      `SELECT source_org, source_repo, target_repo FROM migrations
     WHERE batch_id = ? AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})`,
    ),
    batchItemKeyRow,
    batchId,
  );
  for (const row of rows)
    keys.add(`${row.source_org}/${row.source_repo}\0${row.target_repo}`.toLowerCase());
  return keys;
}

export function batchExists(batchId: string): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM migrations WHERE batch_id = ?
    AND source_provider IN (${EXECUTABLE_PROVIDER_SQL}) LIMIT 1`)
    .get(batchId);
}

export function getBatchSummary(batchId: string): BatchSummary | null {
  const item = getBatchListItem(batchId);
  if (!item) return null;
  return { ...item, migrations: getBatchMigrations(batchId) };
}

export function getBatchListItem(batchId: string): BatchListItem | null {
  const row = getDb()
    .prepare(
      `SELECT ${BATCH_AGG_COLS}
			 FROM migrations
			 WHERE batch_id = ? AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 GROUP BY batch_id`,
    )
    .get(batchId);
  return row ? rowToBatchListItem(row) : null;
}

export function listBatchItemsPaginated(params: PaginationParams): PaginatedResult<BatchListItem> {
  const { page, limit } = params;
  const offset = (page - 1) * limit;
  const { count: total } = queryAggregate(
    getDb().prepare(
      `SELECT COUNT(DISTINCT batch_id) AS count FROM migrations
			 WHERE batch_id IS NOT NULL AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})`,
    ),
    countRow,
  );
  const rows = getDb()
    .prepare(
      `SELECT ${BATCH_AGG_COLS}
			 FROM migrations
			 WHERE batch_id IS NOT NULL AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 GROUP BY batch_id
			 ORDER BY MIN(started_at) DESC
			 LIMIT ? OFFSET ?`,
    )
    .all(limit, offset);
  return {
    data: rows.map(rowToBatchListItem),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

export function searchBatchItemsPaginated(
  params: PaginationParams & { q: string },
): PaginatedResult<BatchListItem> {
  const { page, limit, q } = params;
  const offset = (page - 1) * limit;
  const like = likePattern(q);
  const matchingBatchIds = `
		SELECT DISTINCT batch_id FROM migrations
		WHERE batch_id IS NOT NULL
			AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			AND ${SEARCH_MATCH_CLAUSE}`;
  const { count: total } = queryAggregate(
    getDb().prepare(`SELECT COUNT(*) AS count FROM (${matchingBatchIds})`),
    countRow,
    { $q: like },
  );
  const rows = getDb()
    .prepare(
      `SELECT ${BATCH_AGG_COLS}
			 FROM migrations
			 WHERE batch_id IN (${matchingBatchIds})
				 AND source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 GROUP BY batch_id
			 ORDER BY MIN(started_at) DESC
			 LIMIT $limit OFFSET $offset`,
    )
    .all({ $q: like, $limit: limit, $offset: offset });
  return {
    data: rows.map(rowToBatchListItem),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}
