import { error, fail } from "@sveltejs/kit";
import type { Counts } from "$lib/migrate/types";
import { ownJobActions } from "$lib/server/application/self-service/jobs";
import { getVisibleDetail } from "$lib/server/application/self-service/visible-events";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { targetVisibility } from "$lib/server/core/target-visibility";
import { getEvents } from "$lib/server/migrate/database/events";
import {
  groupedImportMembers,
  isGroupedImportMember,
} from "$lib/server/migrate/database/grouped-imports";
import {
  getMigration,
  ghesQueueBlockers,
  requiresManualImportReview,
} from "$lib/server/migrate/database/migrations";
import {
  fetchMigrationTargetCounts,
  targetCountFailureReason,
} from "$lib/server/migrate/target-counts";

export function migrationDetail(id: string, locals: App.Locals) {
  if (locals?.user?.role === "operator") {
    const detail = getVisibleDetail(locals.user.id, id);
    if (!detail) error(404, "Migration not found");
    return {
      ...detail,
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
