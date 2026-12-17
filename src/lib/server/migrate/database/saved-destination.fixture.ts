import type { Migration } from "$lib/migrate/types";
import { getMigrationExecutor } from "$lib/source-provider";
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

export function emptyGitLabRoles(m: Migration) {
  if (getMigrationExecutor(m.sourceProvider, m.targetPlatform, m.sourceApiUrl) !== "gitlab-ghes")
    return;
  return JSON.stringify({
    runId: "test-profile",
    sourceApiUrl: m.sourceApiUrl,
    path: `${m.sourceOrg}/${m.sourceRepo}`,
    roles: { kind: "at-least", records: [] },
  });
}

/** Insert a fixture row as a real start would have saved it. */
export function insertSavedMigration(migration: Migration): void {
  insertMigration(withSavedDestination(migration), true, emptyGitLabRoles(migration));
}

export function seedMappingStop(id: string, guid: string) {
  const { signal } = new AbortController();
  const job = getGhesImportJobByMigrationId(id)!;
  beginApplianceAttempt(getMigration(id)!, job.id, signal).reviewStop(guid, "mapping_decision");
  releaseReviewedAttempt(id, signal);
}
