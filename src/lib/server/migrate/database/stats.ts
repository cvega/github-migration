import type {
  Counts,
  MigrationState,
  MigrationStats,
  MigrationStatsFilters,
} from "$lib/migrate/types";
import {
  CAPACITY_MIGRATION_STATES,
  migrationStatesSql,
  TERMINAL_MIGRATION_STATES,
} from "$lib/migration-state";
import { countRow, getDb, queryAggregate, queryAll } from "$lib/server/core/db";
import { DEFAULT_MIGRATION_STATS_FILTERS } from "$lib/server/migrate/statistics-filters";
import { EXECUTABLE_PROVIDER_SQL } from "./migrations";

import {
  bandSizes,
  countBatchMigrations,
  countByState,
  DAY_MS,
  recentWindow,
  summarizeDirections,
  summarizeDurations,
  summarizeFailures,
  summarizeSizes,
  summarizeWarnings,
  throughputByDay,
  topOrganizations,
} from "./stats-aggregates";

import {
  stateCountRow,
  statisticsBatchRow,
  statisticsMigrationRow,
  statisticsResourceRow,
} from "./stats-rows";

function buildStatisticsWhere(
  filters: MigrationStatsFilters,
  now: Date,
): { sql: string; parameters: Record<string, string> } {
  const clauses = [`source_provider IN (${EXECUTABLE_PROVIDER_SQL})`];
  const parameters: Record<string, string> = {};
  if (filters.period !== "all") {
    const days = filters.period === "30d" ? 30 : 90;
    parameters.$stats_started_after = new Date(now.getTime() - days * DAY_MS).toISOString();
    clauses.push("started_at >= $stats_started_after");
  }
  if (filters.sourceProvider !== "all") {
    parameters.$stats_source_provider = filters.sourceProvider;
    clauses.push("source_provider = $stats_source_provider");
  }
  if (filters.targetPlatform !== "all") {
    parameters.$stats_target_platform = filters.targetPlatform;
    clauses.push("target_platform = $stats_target_platform");
  }
  if (filters.mode === "single") clauses.push("batch_id IS NULL");
  if (filters.mode === "batch") clauses.push("batch_id IS NOT NULL");
  return { sql: clauses.join(" AND "), parameters };
}

export function getActiveMigrationCount(registeredIds: string[] = []): number {
  return queryAggregate(
    getDb().prepare(
      `SELECT COUNT(*) AS count FROM (
       SELECT 1 FROM migrations m LEFT JOIN migration_batch_items b ON b.migration_id = m.id
       WHERE (source_provider IN (${EXECUTABLE_PROVIDER_SQL})
         AND state IN (${migrationStatesSql(CAPACITY_MIGRATION_STATES)}))
         OR (state IN (${migrationStatesSql(TERMINAL_MIGRATION_STATES)}) AND m.id IN (SELECT value FROM json_each(?)))
       GROUP BY b.batch_id, b.import_number, CASE WHEN b.import_number IS NULL THEN m.id END
       )`,
    ),
    countRow,
    JSON.stringify(registeredIds),
  ).count;
}

export function getMigrationCount(): number {
  return queryAggregate(
    getDb().prepare(
      `SELECT COUNT(*) AS count FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL})`,
    ),
    countRow,
  ).count;
}

export function getStateCounts(): Record<MigrationState, number> {
  const counts: Record<MigrationState, number> = {
    queued: 0,
    pending: 0,
    running: 0,
    cancelling: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    reconciliation_required: 0,
    awaiting_verification: 0,
  };
  const rows = queryAll(
    getDb().prepare(
      `SELECT state, COUNT(*) AS count FROM migrations
			 WHERE source_provider IN (${EXECUTABLE_PROVIDER_SQL}) GROUP BY state`,
    ),
    stateCountRow,
  );
  for (const row of rows) counts[row.state] = row.count;
  return counts;
}

function readBatchStats(
  { sql: statisticsWhere, parameters }: ReturnType<typeof buildStatisticsWhere>,
  now: Date,
) {
  const batchRows = queryAll(
    getDb().prepare(
      `SELECT batch_id, COUNT(*) AS total,
				SUM(CASE WHEN state IN (${migrationStatesSql(TERMINAL_MIGRATION_STATES)}) AND state != 'awaiting_verification' THEN 1 ELSE 0 END) AS completed,
				SUM(CASE WHEN state = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
				SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END) AS failed,
				SUM(CASE WHEN state = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
				SUM(CASE WHEN state = 'reconciliation_required' THEN 1 ELSE 0 END) AS needs_review,
				SUM(CASE WHEN state IN ('queued', 'pending', 'running', 'cancelling') THEN 1 ELSE 0 END) AS active,
				MIN(started_at) AS started_at,
				MAX(completed_at) AS completed_at
			 FROM migrations WHERE ${statisticsWhere} AND batch_id IS NOT NULL
			 GROUP BY batch_id`,
    ),
    statisticsBatchRow,
    parameters,
  );
  const batchStats = batchRows
    .map((row) => {
      const startedTimestamp = Date.parse(row.started_at);
      const completedTimestamp = row.completed_at ? Date.parse(row.completed_at) : Number.NaN;
      const activeBatch = row.active > 0;
      const elapsedEnd = activeBatch ? now.getTime() : completedTimestamp;
      const elapsedSeconds =
        Number.isFinite(startedTimestamp) && Number.isFinite(elapsedEnd)
          ? Math.max(0, Math.round((elapsedEnd - startedTimestamp) / 1000))
          : null;
      return {
        id: row.batch_id,
        total: row.total,
        completed: row.completed,
        completionRate: Math.round((row.completed / row.total) * 1000) / 10,
        succeeded: row.succeeded,
        failed: row.failed,
        cancelled: row.cancelled,
        needsReview: row.needs_review,
        active: activeBatch,
        needsAttention: activeBatch || row.failed > 0 || row.needs_review > 0,
        elapsedSeconds,
        startedAt: row.started_at,
      };
    })
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  const attentionBatches = batchStats.filter((batch) => batch.needsAttention).slice(0, 5);
  const recentCompletedBatches = batchStats.filter((batch) => !batch.needsAttention).slice(0, 5);
  return [...attentionBatches, ...recentCompletedBatches];
}

function readResources({
  sql: statisticsWhere,
  parameters,
}: ReturnType<typeof buildStatisticsWhere>) {
  const resourceRow = queryAggregate(
    getDb().prepare(
      `SELECT
				SUM(COALESCE(json_extract(target_counts, '$.commits'), 0)) AS commits,
				SUM(COALESCE(json_extract(target_counts, '$.branches'), 0)) AS branches,
				SUM(COALESCE(json_extract(target_counts, '$.tags'), 0)) AS tags,
				SUM(COALESCE(json_extract(target_counts, '$.issues'), 0)) AS issues,
				SUM(COALESCE(json_extract(target_counts, '$.pullRequests'), 0)) AS pull_requests,
				SUM(COALESCE(json_extract(target_counts, '$.releases'), 0)) AS releases,
				COUNT(*) AS migration_count
			 FROM migrations WHERE ${statisticsWhere} AND state = 'succeeded'
				 AND CASE WHEN json_valid(target_counts) THEN
           json_type(target_counts, '$.commits') = 'integer' AND json_extract(target_counts, '$.commits') >= 0
           AND json_type(target_counts, '$.branches') = 'integer' AND json_extract(target_counts, '$.branches') >= 0
           AND json_type(target_counts, '$.tags') = 'integer' AND json_extract(target_counts, '$.tags') >= 0
           AND json_type(target_counts, '$.issues') = 'integer' AND json_extract(target_counts, '$.issues') >= 0
           AND json_type(target_counts, '$.pullRequests') = 'integer' AND json_extract(target_counts, '$.pullRequests') >= 0
           AND json_type(target_counts, '$.releases') = 'integer' AND json_extract(target_counts, '$.releases') >= 0
         ELSE 0 END`,
    ),
    statisticsResourceRow,
    parameters,
  );
  const resources: Counts & { migrationCount: number } = {
    commits: resourceRow.commits ?? 0,
    branches: resourceRow.branches ?? 0,
    tags: resourceRow.tags ?? 0,
    issues: resourceRow.issues ?? 0,
    pullRequests: resourceRow.pull_requests ?? 0,
    releases: resourceRow.releases ?? 0,
    migrationCount: resourceRow.migration_count ?? 0,
  };
  return resources;
}

export function getMigrationStats(
  filters: MigrationStatsFilters = DEFAULT_MIGRATION_STATS_FILTERS,
  now = new Date(),
): MigrationStats {
  const database = getDb();
  const where = buildStatisticsWhere(filters, now);
  const migrationRows = queryAll(
    database.prepare(
      `SELECT id, started_at, state, source_provider, source_api_url, target_platform,
				elapsed_seconds, source_size_kb, source_org, source_repo,
				warnings_count, batch_id, completed_at, failure_reason
			 FROM migrations WHERE ${where.sql}`,
    ),
    statisticsMigrationRow,
    where.parameters,
  );
  const states = countByState(migrationRows);
  return {
    ...states,
    ...summarizeDurations(migrationRows, states.byState.succeeded),
    ...summarizeSizes(migrationRows, states.byState.succeeded),
    batchStats: readBatchStats(where, now),
    resources: readResources(where),
    directions: summarizeDirections(migrationRows),
    warnings: summarizeWarnings(migrationRows),
    topOrgs: topOrganizations(migrationRows),
    ...summarizeFailures(migrationRows, states.byState.failed),
    sizeStats: bandSizes(migrationRows),
    ...countBatchMigrations(migrationRows),
    ...throughputByDay(migrationRows),
    recentWindow: recentWindow(migrationRows, now),
  };
}
