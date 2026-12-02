import type { MigrationTargetProfile } from "$lib/migration-target";
import { type MannequinMatch, matchMannequins } from "$lib/server/application/mannequin-matches";
import {
  getTargetMannequinClient,
  getTargetUserReadiness,
  listAllOrganizationMannequins,
} from "$lib/server/application/mannequins";
import {
  type IdentityMapping,
  listOrganizationIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";

import {
  type ReclaimStatus,
  saveReclaimObservations,
} from "$lib/server/migrate/database/reclaim-observations";

const unavailable = { text: "Status unavailable right now" };
export function readyKey(org: string, mapping: IdentityMapping, id: string) {
  return JSON.stringify([
    org,
    mapping.sourceOrigin,
    mapping.sourceKind,
    mapping.sourceIdentity,
    id,
    mapping.targetLogin,
  ]);
}

async function statusForMatch(
  target: MigrationTargetProfile,
  org: string,
  mapping: IdentityMapping,
  match: MannequinMatch,
  invitations: Map<string, IdentityMapping>,
): Promise<ReclaimStatus> {
  if (match.kind === "missing") return { text: "Mapped · ready to invite after import" };
  if (match.kind !== "matched" || !mapping.targetLogin) return { text: "" };
  const { id, claimant } = match.mannequin;
  if (claimant)
    return claimant.login.toLowerCase() === mapping.targetLogin.toLowerCase()
      ? { text: "Claimed their history", tone: "success" }
      : { text: `Claimed by @${claimant.login}`, tone: "danger" };
  const invitation = invitations.get(id);
  if (invitation?.status === "invitation_pending")
    return {
      text: "Invitation may have been sent · check GitHub before sending again",
      tone: "warning",
    };
  if (invitation?.status === "invitation_sent")
    return {
      text:
        invitation.targetLogin?.toLowerCase() === mapping.targetLogin.toLowerCase()
          ? "Invitation sent · waiting for them to accept"
          : "",
    };
  try {
    if (
      (await getTargetUserReadiness(getTargetMannequinClient(target), org, mapping.targetLogin)) ===
      "ready"
    ) {
      return { text: "Ready to invite", ready: readyKey(org, mapping, id) };
    }
  } catch {
    return unavailable;
  }
  return { text: "" };
}

export async function refreshOrganizationStatuses(target: MigrationTargetProfile, org: string) {
  const rows = listOrganizationIdentityMappings(target.apiUrl, org);
  const approvals = rows.filter(
    (row) => row.sourceKind.startsWith("mannequin-") && row.status === "approved",
  );
  if (!approvals.length) return;
  const asOf = new Date().toISOString();
  const observations = new Map<IdentityMapping, ReclaimStatus>();
  let mannequins: Awaited<ReturnType<typeof listAllOrganizationMannequins>>;
  try {
    mannequins = await listAllOrganizationMannequins(getTargetMannequinClient(target), org);
  } catch {
    for (const row of approvals) observations.set(row, unavailable);
    saveReclaimObservations(observations, asOf);
    return;
  }
  const invitations = new Map(
    rows.filter((row) => row.sourceKind === "mannequin").map((row) => [row.sourceIdentity, row]),
  );
  for (const [row, match] of matchMannequins(approvals, mannequins)) {
    const value = await statusForMatch(target, org, row, match, invitations);
    observations.set(row, value);
  }
  saveReclaimObservations(observations, asOf);
}
