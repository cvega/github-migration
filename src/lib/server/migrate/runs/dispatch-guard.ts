import type { Migration } from "$lib/migrate/types";
import { targetListError } from "$lib/server/core/target-list";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { hasSavedRemoteWork, hasUnexpectedDispatchCheckpoint } from "../database/migrations";
import { getExecutorForMigration, type RegisteredMigrationExecutor } from "../executors/registry";
import { resolveSavedDestination } from "../saved-destination";

/** Where a run is about to start or continue. */
type DispatchEntry = "queue" | "recovery" | "restart";

type GuardedDispatch =
  | { migration: Migration; executor: RegisteredMigrationExecutor; refusal: null }
  | {
      migration: null;
      executor: null;
      refusal: string;
      state: "failed" | "reconciliation_required";
    };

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
  const resolution = resolveSavedDestination(stored);
  if (hasUnexpectedDispatchCheckpoint(stored.id, entry))
    return {
      migration: null,
      executor: null,
      state: "reconciliation_required",
      refusal: resolution.cause ?? "Migration has an unresolved remote checkpoint",
    };
  if (resolution.cause === null) {
    const migration = { ...stored, ...resolution.destination };
    // The list may have changed while a fresh run was queued.
    if (entry === "queue") {
      const refusal = targetListError(
        requireMigrationTargetProfile(migration.targetProfileId),
        migration.targetOrg,
      );
      if (refusal) return { migration: null, executor: null, refusal, state: "failed" };
    }
    return { migration, executor: getExecutorForMigration(migration), refusal: null };
  }
  const savedWork = hasSavedRemoteWork(stored.id);
  if (entry === "restart" && stored.requestOptions === null && !savedWork)
    return { migration: stored, executor: getExecutorForMigration(stored), refusal: null };
  return {
    migration: null,
    executor: null,
    refusal: resolution.cause,
    state: savedWork ? "reconciliation_required" : "failed",
  };
}
