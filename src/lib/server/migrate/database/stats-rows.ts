import { z } from "zod";
import { ALL_MIGRATION_STATES } from "$lib/migration-state";
import { isTargetPlatform } from "$lib/migration-target";
import { lenientNumber, lenientText, storedNumber } from "$lib/server/core/db";
import { isSourceProvider, type SourceProvider } from "$lib/source-provider";
import type { TargetPlatform } from "$lib/target-platform";

const migrationState = z.enum(ALL_MIGRATION_STATES);

export const stateCountRow = z
  .object({ state: migrationState, count: storedNumber })
  .describe("migration state count");

export const statisticsMigrationRow = z
  .object({
    id: z.string(),
    started_at: z.string(),
    state: migrationState,
    source_provider: z.custom<SourceProvider>(isSourceProvider),
    source_api_url: z.string(),
    target_platform: z.custom<TargetPlatform>(isTargetPlatform),
    // Nullable columns read as they do for a migration record.
    elapsed_seconds: lenientNumber,
    source_size_kb: lenientNumber,
    source_org: z.string(),
    source_repo: z.string(),
    warnings_count: storedNumber,
    batch_id: lenientText,
    completed_at: lenientText,
    failure_reason: lenientText,
  })
  .describe("migration statistics");

export const statisticsBatchRow = z
  .object({
    batch_id: z.string(),
    total: storedNumber,
    completed: storedNumber,
    succeeded: storedNumber,
    failed: storedNumber,
    cancelled: storedNumber,
    needs_review: storedNumber,
    active: storedNumber,
    started_at: z.string(),
    completed_at: z.string().nullable(),
  })
  .describe("batch statistics");

// SUM over no matching rows is NULL, which the totals below read as zero.
export const statisticsResourceRow = z
  .object({
    commits: storedNumber.nullable(),
    branches: storedNumber.nullable(),
    tags: storedNumber.nullable(),
    issues: storedNumber.nullable(),
    pull_requests: storedNumber.nullable(),
    releases: storedNumber.nullable(),
    migration_count: storedNumber.nullable(),
  })
  .describe("migrated resource totals");

export type StatisticsRow = z.infer<typeof statisticsMigrationRow>;
