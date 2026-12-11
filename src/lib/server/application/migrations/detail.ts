import { error, fail } from "@sveltejs/kit";
import type { Counts, Migration } from "$lib/migrate/types";
import { ownJobActions } from "$lib/server/application/self-service/jobs";
import { getVisibleDetail } from "$lib/server/application/self-service/visible-events";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { targetVisibility } from "$lib/server/core/target-visibility";
import { getEvents } from "$lib/server/migrate/database/events";
import {
  groupedImportMembers,
  isGroupedImportMember,
  localReviewDecisions,
} from "$lib/server/migrate/database/grouped-imports";
import {
  getMigration,
  ghesQueueBlockers,
  requiresManualImportReview,
} from "$lib/server/migrate/database/migrations";
import { archiveReviewMessage } from "$lib/server/migrate/ghes/archive-identities";
import { continueArchiveReview } from "$lib/server/migrate/manager";
import {
  fetchMigrationTargetCounts,
  targetCountFailureReason,
} from "$lib/server/migrate/target-counts";
import { restartValidationInput } from "$lib/server/migrate/validate";
import { checkMigrationAdmission } from "../migration-policy";
import { ownedExecutionGrant, recordOperatorContinuation } from "../self-service/jobs";
import { authorizedGroupedMember, reviewLabel } from "./grouped-review";

function canContinue(migration: Migration, locals: App.Locals) {
  if (locals?.user?.role === "operator" && locals.user.id !== migration.ownerUserId) return false;
  if (!migration.ownerUserId) return authorizedGroupedMember(migration);
  return (
    !!ownedExecutionGrant(migration.ownerUserId, migration)?.canMigrate &&
    checkMigrationAdmission(restartValidationInput(migration, {})).admitted
  );
}

function archiveReview(id: string, locals: App.Locals) {
  const migration = getMigration(id);
  if (
    migration?.state !== "reconciliation_required" ||
    isGroupedImportMember(id) ||
    (locals?.user?.role === "operator" && migration.ownerUserId !== locals.user.id)
  )
    return null;
  const missing = localReviewDecisions(migration);
  return (
    missing && {
      message: missing.length
        ? archiveReviewMessage(missing)
        : "Every person and team in the kept export has a decision.",
      label: missing.length ? reviewLabel(missing) : null,
      ready: !missing.length && canContinue(migration, locals),
    }
  );
}

export function continueImport(id: string, locals: App.Locals) {
  if (locals?.user?.role !== "operator") requireAdminIfAuthEnabled(locals);
  if (!continueArchiveReview(id, (migration) => canContinue(migration, locals)))
    return fail(409, { reviewError: "This import is no longer available to continue." });
  if (locals?.user?.role === "operator") recordOperatorContinuation(locals.user.id, id);
  return { queued: true };
}

export function migrationDetail(id: string, locals: App.Locals) {
  if (locals?.user?.role === "operator") {
    const detail = getVisibleDetail(locals.user.id, id);
    if (!detail) error(404, "Migration not found");
    return {
      ...detail,
      archiveReview: archiveReview(id, locals),
      waitingForReview: ghesQueueBlockers(detail.migration).length > 0,
      manualReview: requiresManualImportReview(id),
      scoped: true,
      visibility: targetVisibility({
        id: detail.migration.targetProfileId,
        apiUrl: detail.migration.targetApiUrl,
      }),
      ...ownJobActions(locals.user.id, id),
    };
  }
  const migration = getMigration(id);
  if (!migration) throw error(404, "Migration not found");

  const migrationEvents = getEvents(id);
  const grouped = isGroupedImportMember(id);

  return {
    scoped: false,
    archiveReview: archiveReview(id, locals),
    visibility: targetVisibility({ id: migration.targetProfileId, apiUrl: migration.targetApiUrl }),
    manualReview: requiresManualImportReview(id),
    blockers: ghesQueueBlockers(migration),
    canCancel: true,
    canRestart: !grouped,
    ...(grouped ? { groupedRepositoryCount: groupedImportMembers(id).length } : {}),
    migration,
    events: migrationEvents,
    eventCursor: migrationEvents.at(-1)?.id ?? 0,
  };
}

export async function refreshCounts(id: string, locals: App.Locals) {
  if (locals?.user?.role === "operator") return fail(403, { countsError: "Not permitted." });
  requireAdminIfAuthEnabled(locals);
  const migration = getMigration(id);
  if (!migration) return fail(404, { countsError: "Migration not found." });
  if (migration.state !== "succeeded") {
    return fail(409, { countsError: "Counts can only be fetched for a successful migration." });
  }
  if (migration.targetCounts) return { countsCollected: true };

  let counts: Counts;
  try {
    counts = await fetchMigrationTargetCounts(migration);
  } catch (error) {
    const reason = targetCountFailureReason(error);
    console.warn(`Could not fetch target resource counts for migration ${id}: ${reason}`);
    return fail(502, { countsError: `Could not fetch target resource counts: ${reason}` });
  }
  if (getMigration(migration.id)?.state !== "succeeded") {
    return fail(409, { countsError: "The migration changed. Reload to see its latest counts." });
  }
  return { currentTarget: { id: migration.id, observedAt: new Date().toISOString(), counts } };
}
