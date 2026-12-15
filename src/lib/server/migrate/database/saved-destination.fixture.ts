import type { Migration } from "$lib/migrate/types";
import { beginApplianceAttempt, releaseReviewedAttempt } from "./ghes-slot";
import { getGhesImportJobByMigrationId } from "./import-jobs";
import { getMigration, insertMigration } from "./migrations";

/**
 * Test fixture: save the destination a real start serializes (its admitted target
 * columns) under any options the test set. Options a test sets explicitly win, so
 * deliberate contradictions and unreadable options are kept as written.
 */
function withSavedDestination(migration: Migration): Migration {
  let options: Record<string, unknown> = {};
  if (migration.requestOptions !== null) {
    try {
      const value: unknown = JSON.parse(migration.requestOptions);
      if (!value || typeof value !== "object" || Array.isArray(value)) return migration;
      options = value as Record<string, unknown>;
    } catch {
      return migration;
    }
  }
  return {
    ...migration,
    requestOptions: JSON.stringify({
      targetProfileId: migration.targetProfileId,
      targetOrg: migration.targetOrg,
      targetRepo: migration.targetRepo,
      ...options,
    }),
  };
}

/** Insert a fixture row as a real start would have saved it. */
export function insertSavedMigration(migration: Migration): void {
  insertMigration(withSavedDestination(migration));
}

export function seedMappingStop(id: string, guid: string) {
  const { signal } = new AbortController();
  const job = getGhesImportJobByMigrationId(id)!;
  beginApplianceAttempt(getMigration(id)!, job.id, signal)(guid, "mapping_decision");
  releaseReviewedAttempt(id, signal);
}
