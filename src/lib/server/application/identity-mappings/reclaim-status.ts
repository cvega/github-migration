import type { MigrationTargetProfile } from "$lib/migration-target";
import { matchMannequins } from "$lib/server/application/mannequin-matches";
import {
  getTargetMannequinClient,
  listAllOrganizationMannequins,
} from "$lib/server/application/mannequins";
import { listOrganizationIdentityMappings } from "$lib/server/migrate/database/identity-mappings";

export async function reclaimStatuses(target: MigrationTargetProfile, org: string) {
  const rows = listOrganizationIdentityMappings(target.apiUrl, org);
  const approvals = rows.filter(
    (row) => row.sourceKind.startsWith("mannequin-") && row.status === "approved",
  );
  const statuses: Record<string, "claimed" | "sent" | "mapped"> = {};
  if (!approvals.length) return statuses;
  try {
    const mannequins = await listAllOrganizationMannequins(getTargetMannequinClient(target), org);
    const invitations = new Map(
      rows.filter((row) => row.sourceKind === "mannequin").map((row) => [row.sourceIdentity, row]),
    );
    for (const [row, match] of matchMannequins(approvals, mannequins)) {
      const key = JSON.stringify([row.sourceKind, row.sourceIdentity]);
      if (match.kind === "missing") statuses[key] = "mapped";
      if (match.kind !== "matched") continue;
      const { id, claimant } = match.mannequin;
      const invitation = invitations.get(id);
      if (claimant) {
        if (claimant.login.toLowerCase() === row.targetLogin?.toLowerCase())
          statuses[key] = "claimed";
      } else if (!invitation || invitation.status === "unmapped") statuses[key] = "mapped";
      else if (
        invitation.status === "invitation_sent" &&
        invitation.targetLogin?.toLowerCase() === row.targetLogin?.toLowerCase()
      )
        statuses[key] = "sent";
    }
  } catch {
    // A lost read cannot establish the outcome of an invitation.
  }
  return statuses;
}
