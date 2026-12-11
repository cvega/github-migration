import { error, fail } from "@sveltejs/kit";
import type { BatchImport } from "$lib/migrate/batch-imports";
import type { Migration } from "$lib/migrate/types";
import { requireAdminIfAuthEnabled, requireUser } from "$lib/server/core/auth/authorization";
import { targetListError } from "$lib/server/core/target-list";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import {
  batchMappingReviews,
  groupedImportMembers,
  localReviewDecisions,
} from "$lib/server/migrate/database/grouped-imports";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { archiveReviewMessage } from "$lib/server/migrate/ghes/archive-identities";
import { drainQueue } from "$lib/server/migrate/manager";
import { requeueGroupedMapping } from "$lib/server/migrate/runs/queue";
import { resolveSavedDestination } from "$lib/server/migrate/saved-destination";
import { restartValidationInput } from "$lib/server/migrate/validate";
import { checkMigrationAdmission } from "../migration-policy";
import { continueOwnedImport } from "../self-service/jobs";

export function authorizedGroupedMember(member: Migration) {
  return (
    resolveSavedDestination(member).cause === null &&
    !targetListError(requireMigrationTargetProfile(member.targetProfileId), member.targetOrg) &&
    member.ownerUserId === undefined &&
    checkMigrationAdmission(restartValidationInput(member, {})).admitted
  );
}

export function reviewLabel(missing: { kind: "user" | "team" }[]) {
  const people = missing.filter((row) => row.kind === "user").length;
  const teams = missing.length - people;
  return (
    "Review " +
    [
      people && `${people} ${people === 1 ? "person" : "people"}`,
      teams && `${teams} ${teams === 1 ? "team" : "teams"}`,
    ]
      .filter(Boolean)
      .join(" and ")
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
    const missing = localReviewDecisions(first);
    return [
      {
        number,
        status: "Needs review",
        steps: {
          Export: "Complete",
          Check: missing ? "Needs review" : "Complete",
          Upload: missing ? "Pending" : "Complete",
          Map: missing ? "Pending" : "Needs review",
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
          status: missing ? "In export" : "Uploaded",
        })),
        mappingReview: {
          message: missing
            ? missing.length
              ? archiveReviewMessage(missing)
              : "Every person and team in the kept export has a decision. Continue the import."
            : first.failureReason,
          ...(missing?.length && { reviewLabel: reviewLabel(missing) }),
          continueMember:
            !missing?.length && members.every(authorizedGroupedMember) ? leader : null,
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
  drainQueue();
  return { queued: true };
}

export async function continueOwnedMappingReview(
  batchId: string,
  request: Request,
  locals: App.Locals,
) {
  const user = requireUser(locals);
  const fields = [...(await request.formData())];
  const member = fields[0]?.[1];
  if (
    user.role !== "operator" ||
    fields.length !== 1 ||
    fields[0]?.[0] !== "member" ||
    typeof member !== "string" ||
    !continueOwnedImport(user.id, batchId, member)
  )
    return fail(409, { reviewError: "This import is no longer available to continue." });
  return { queued: true };
}
