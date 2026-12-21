import type { Migration } from "$lib/migrate/types";
import { targetListError } from "$lib/server/core/target-list";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { supportsGroupedImports } from "$lib/source-provider";
import {
  hasFreshExportCheckpoint,
  hasGroupedMappingCheckpoint,
  isGroupedImportMember,
} from "../database/grouped-imports";
import {
  hasContradictoryRouteEvidence,
  hasSavedRemoteWork,
  hasUnexpectedDispatchCheckpoint,
  undispatchedState,
} from "../database/migrations";
import { getExecutorForMigration, type RegisteredMigrationExecutor } from "../executors/registry";
import { resolveSavedDestination } from "../saved-destination";

/** Where a run is about to start or continue. */
type DispatchEntry = "queue" | "recovery" | "restart" | "group" | "verification";

type GuardedDispatch =
  | { migration: Migration; executor: RegisteredMigrationExecutor; refusal: null }
  | {
      migration: null;
      executor: null;
      refusal: string;
      state: "failed" | "reconciliation_required";
    };

function refusedDispatch(id: string, refusal: string): GuardedDispatch {
  return { migration: null, executor: null, refusal, state: undispatchedState(id) };
}

function unexpectedCheckpoint(id: string, entry: DispatchEntry) {
  if (entry === "verification") return hasContradictoryRouteEvidence(id);
  if (entry !== "group") return hasUnexpectedDispatchCheckpoint(id, entry);
  return (
    hasSavedRemoteWork(id) && !hasFreshExportCheckpoint(id) && !hasGroupedMappingCheckpoint(id)
  );
}

/**
 * The only entry that selects an executor for a queued, recovered or restarted run
 * (a check rejects any other caller). The saved destination is resolved before
 * any executor exists, and the run continues with the resolved destination.
 *
 * A restart may rebuild a run without saved options from its columns only when
 * the run holds no saved remote ID or checkpoint: that work resumes or is refused,
 * never started fresh. A refusal changes nothing; the caller records the outcome.
 */
export function guardDispatch(stored: Migration, entry: DispatchEntry): GuardedDispatch {
  if (entry !== "verification" && isGroupedImportMember(stored.id) !== (entry === "group"))
    return refusedDispatch(stored.id, "Shared import requires a whole-import claim");
  if (
    entry === "group" &&
    !supportsGroupedImports(stored.sourceProvider, stored.targetPlatform, stored.sourceApiUrl)
  )
    return refusedDispatch(stored.id, "Unsupported shared import route");
  const resolution = resolveSavedDestination(stored);
  if (unexpectedCheckpoint(stored.id, entry))
    return {
      migration: null,
      executor: null,
      state: "reconciliation_required",
      refusal: resolution.cause ?? "Migration has an unresolved remote checkpoint",
    };
  if (resolution.cause === null) {
    const migration = { ...stored, ...resolution.destination };
    // A saved exporter can still submit an import. Once GHEC has assigned an
    // import ID, recovery only needs to monitor the admitted destination.
    if (
      entry === "queue" ||
      migration.targetPlatform === "ghes" ||
      (entry === "recovery" && !migration.githubMigrationId)
    ) {
      const refusal = targetListError(
        requireMigrationTargetProfile(migration.targetProfileId),
        migration.targetOrg,
      );
      if (refusal) return refusedDispatch(stored.id, refusal);
    }
    return { migration, executor: getExecutorForMigration(migration), refusal: null };
  }
  if (entry === "restart" && stored.requestOptions === null && !hasSavedRemoteWork(stored.id))
    return { migration: stored, executor: getExecutorForMigration(stored), refusal: null };
  return refusedDispatch(stored.id, resolution.cause);
}
