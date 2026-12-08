import { error, fail } from "@sveltejs/kit";
import type { BatchImport } from "$lib/migrate/batch-imports";
import type { Migration } from "$lib/migrate/types";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { targetListError } from "$lib/server/core/target-list";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import {
  batchMappingReviews,
  groupedImportMembers,
} from "$lib/server/migrate/database/grouped-imports";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { requeueGroupedMapping } from "$lib/server/migrate/runs/queue";
import { resolveSavedDestination } from "$lib/server/migrate/saved-destination";
import { restartValidationInput } from "$lib/server/migrate/validate";
import { checkMigrationAdmission } from "../migration-policy";
import { ownedExecutionGrant } from "../self-service/jobs";

export function authorizedGroupedMember(member: Migration) {
  return (
    resolveSavedDestination(member).cause === null &&
    !targetListError(requireMigrationTargetProfile(member.targetProfileId), member.targetOrg) &&
    (!member.ownerUserId || !!ownedExecutionGrant(member.ownerUserId, member)?.canMigrate) &&
    checkMigrationAdmission(restartValidationInput(member, {})).admitted
  );
}

export function mappingReviewCards(id: string, locals: App.Locals): BatchImport[] {
  requireAdminIfAuthEnabled(locals);
  return batchMappingReviews(id).flatMap(({ number, leader }) => {
    const members = groupedImportMembers(leader).map(getMigration);
    const first = members[0];
    if (
      !first?.failureReason ||
      !members.every((m): m is Migration => m?.state === "reconciliation_required")
    )
      return [];
    return [
      {
        number,
        status: "Needs review",
        steps: {
          Export: "Complete",
          Check: "Complete",
          Upload: "Complete",
          Map: "Needs review",
          Import: "Pending",
          Unlock: "Pending",
        },
        projects: [...new Set(members.map((m) => m.sourceOrg))],
        host: new URL(first.targetApiUrl).host,
        targetOrganization: first.targetOrg,
        sizeKb: members.reduce<number | null>(
          (total, m) => (total === null || m.sourceSizeKb === null ? null : total + m.sourceSizeKb),
          0,
        ),
        repositories: members.map((m) => ({
          migrationId: m.id,
          source: `${m.sourceOrg}/${m.sourceRepo}`,
          target: `${m.targetOrg}/${m.targetRepo}`,
          sizeKb: m.sourceSizeKb,
          status: "Uploaded",
        })),
        mappingReview: {
          message: first.failureReason,
          continueMember: members.every(authorizedGroupedMember) ? leader : null,
        },
      },
    ];
  });
}

export async function continueMappingReview(batchId: string, request: Request, locals: App.Locals) {
  requireAdminIfAuthEnabled(locals);
  const member = (await request.formData()).get("member");
  if (typeof member !== "string" || getMigration(member)?.batchId !== batchId)
    error(404, "Import not found");
  if (!requeueGroupedMapping(member, authorizedGroupedMember))
    return fail(409, { reviewError: "This import is no longer available to continue." });
  return { queued: true };
}
