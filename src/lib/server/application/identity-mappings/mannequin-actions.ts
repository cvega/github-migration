import { fail } from "@sveltejs/kit";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { type MannequinMatch, matchMannequins } from "$lib/server/application/mannequin-matches";
import {
  getTargetMannequinClient,
  getTargetUserReadiness,
  inviteMappedMannequin,
  isMannequinTargetAuthAvailable,
  listAllOrganizationMannequins,
  mannequinTargetCredentialError,
} from "$lib/server/application/mannequins";
import type { GitHubClient } from "$lib/server/core/github";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  type IdentityMapping,
  listIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityText } from "$lib/server/migrate/source-identity";

import { readyKey, refreshOrganizationStatuses } from "./reclaim-status";

function mappingTarget(data: FormData) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "").trim();
  if (!target?.organizations.includes(organization)) {
    return { failure: fail(400, { error: "Choose a configured target organization." }) } as const;
  }
  if (!isMannequinTargetAuthAvailable(target) || mannequinTargetCredentialError(target)) {
    return {
      failure: fail(503, {
        error: mannequinTargetCredentialError(target) ?? "Target authentication is not configured.",
      }),
    } as const;
  }
  return { target, organization } as const;
}

export async function refreshStatuses(data: FormData) {
  const scope = mappingTarget(data);
  if (scope.failure) return scope.failure;
  if (scope.target.platform !== "ghec") return fail(400, { error: "Select a GHEC target." });
  for (const org of scope.target.organizations)
    await refreshOrganizationStatuses(scope.target, org);
  return { success: "Reclaim status check completed." };
}

async function applyMannequinMatch(
  client: GitHubClient,
  target: MigrationTargetProfile,
  organization: string,
  match: MannequinMatch | undefined,
  mapping: IdentityMapping,
  locals: App.Locals,
) {
  const targetLogin = mapping.targetLogin;
  if (!targetLogin || !match || match.kind !== "matched") return match?.kind ?? "missing";
  const mannequin = match.mannequin;
  if (mannequin.claimant)
    return mannequin.claimant.login.toLowerCase() === targetLogin.toLowerCase()
      ? "accepted"
      : "claimed by another user";
  let readiness: Awaited<ReturnType<typeof getTargetUserReadiness>>;
  try {
    readiness = await getTargetUserReadiness(client, organization, targetLogin);
  } catch (error) {
    console.error(safeErrorReason(error, "[mannequins] target readiness failed"));
    return "target check failed";
  }
  if (readiness !== "ready") return readiness;
  // An approval can change while checking membership. Confirm its unique owner before reserving the invitation.
  const approvals = approvedMappings(target, organization);
  const owner = approvals.find(
    (row) =>
      row.sourceOrigin === mapping.sourceOrigin &&
      row.sourceKind === mapping.sourceKind &&
      row.sourceIdentity === mapping.sourceIdentity,
  );
  if (
    !owner ||
    owner.targetLogin !== targetLogin ||
    matchMannequins(approvals, [mannequin]).get(owner)?.kind !== "matched"
  )
    return "mapping changed";
  const invitation = await inviteMappedMannequin(
    client,
    target,
    organization,
    mannequin.id,
    targetLogin,
    locals,
  );
  return invitation.outcome === "invitation rejected"
    ? `GitHub rejected the invitation (HTTP ${invitation.status})`
    : invitation.outcome;
}

export async function checkMappings(data: FormData) {
  const scope = mappingTarget(data);
  if (scope.failure) return scope.failure;
  const { target, organization } = scope;
  const mappings = listIdentityMappings(target.apiUrl, organization).filter(
    (mapping) => mapping.sourceKind !== "mannequin" && !mapping.sourceKind.endsWith(":team"),
  );
  try {
    const client = getTargetMannequinClient(target);
    const mannequinMappings = mappings.filter((mapping) =>
      mapping.sourceKind.startsWith("mannequin-"),
    );
    const mannequins =
      mannequinMappings.length > 0 ? await listAllOrganizationMannequins(client, organization) : [];
    const matches = matchMannequins(mannequinMappings, mannequins);
    const invitationStates = new Map(
      listIdentityMappings(target.apiUrl, organization)
        .filter((mapping) => mapping.sourceKind === "mannequin")
        .map((mapping) => [mapping.sourceIdentity, mapping]),
    );
    const readiness = new Map<string, Awaited<ReturnType<typeof getTargetUserReadiness>>>();
    const checked = [];
    for (const mapping of mappings) {
      let user = "unmapped";
      if (mapping.targetLogin) {
        const loginKey = mapping.targetLogin.toLowerCase();
        let state = readiness.get(loginKey);
        if (!state) {
          state = await getTargetUserReadiness(client, organization, mapping.targetLogin);
          readiness.set(loginKey, state);
        }
        user = state;
      }
      const match = matches.get(mapping);
      const claimant = match?.kind === "matched" ? match.mannequin.claimant : null;
      const invitation =
        match?.kind === "matched" ? invitationStates.get(match.mannequin.id) : null;
      checked.push({
        sourceKind: mapping.sourceKind,
        sourceKey: mapping.sourceIdentity,
        sourceLabel: sourceIdentityText(mapping.sourceKind, mapping.sourceIdentity),
        user,
        match: match?.kind ?? null,
        claimant: claimant?.login ?? null,
        invitationStatus: invitation?.status ?? null,
        invitationTarget: invitation?.targetLogin ?? null,
      });
    }
    return { success: "Target users and mannequin matches checked.", checked };
  } catch (error) {
    console.error(safeErrorReason(error, "[mannequins] mapping check failed"));
    return fail(502, {
      error: "Could not check mappings against GitHub. Verify target access and try again.",
    });
  }
}

function approvedMappings(target: MigrationTargetProfile, org: string) {
  return listIdentityMappings(target.apiUrl, org).filter(
    (row) =>
      row.sourceKind.startsWith("mannequin-") && row.status === "approved" && row.targetLogin,
  );
}

async function applyOrganization(
  target: MigrationTargetProfile,
  org: string,
  locals: App.Locals,
  selected?: Set<FormDataEntryValue>,
) {
  const mappings = approvedMappings(target, org);
  const outcomes: Array<{ sourceKind: string; sourceIdentity: string; outcome: string }> = [];
  if (!mappings.length) return outcomes;
  const client = getTargetMannequinClient(target);
  const mannequins = await listAllOrganizationMannequins(client, org);
  for (const [mapping, match] of matchMannequins(mappings, mannequins)) {
    if (
      selected &&
      (match.kind !== "matched" || !selected.has(readyKey(org, mapping, match.mannequin.id)))
    )
      continue;
    const outcome = await applyMannequinMatch(client, target, org, match, mapping, locals);
    outcomes.push({
      sourceKind: mapping.sourceKind,
      sourceIdentity: mapping.sourceIdentity,
      outcome,
    });
  }
  return outcomes;
}

async function sendReady(target: MigrationTargetProfile, data: FormData, locals: App.Locals) {
  let sent = 0;
  let uncertain = 0;
  const failures = new Map<string, number>();
  for (const org of target.organizations) {
    const selected = new Set(data.getAll(`ready:${org}`));
    if (!selected.size) continue;
    const outcomes = await applyOrganization(target, org, locals, selected).finally(() =>
      refreshOrganizationStatuses(target, org),
    );
    for (const { outcome } of outcomes) {
      if (outcome === "invitation sent") sent++;
      else if (
        outcome === "invitation outcome uncertain" ||
        outcome === "invitation already sent or uncertain"
      )
        uncertain++;
      else failures.set(outcome, (failures.get(outcome) ?? 0) + 1);
    }
    const changed = selected.size - outcomes.length;
    if (changed > 0)
      failures.set(
        "mapping no longer ready",
        (failures.get("mapping no longer ready") ?? 0) + changed,
      );
  }
  const failed = [...failures].map(
    ([reason, n]) => `Couldn't send ${n} invitation${n === 1 ? "" : "s"}: ${reason}.`,
  );
  if (uncertain) failed.push("Invitation may have been sent · check GitHub before sending again.");
  return { success: [`Sent ${sent} invitation${sent === 1 ? "" : "s"}.`, ...failed].join(" ") };
}

export async function applyMappings(data: FormData, locals: App.Locals) {
  const scope = mappingTarget(data);
  if (scope.failure) return scope.failure;
  const { target, organization } = scope;
  try {
    if (target.platform === "ghec") return await sendReady(target, data, locals);
    const outcomes = await applyOrganization(target, organization, locals);
    if (!outcomes.length)
      return fail(400, { error: "No approved mannequin mappings are available." });
    return { success: "Finished processing mannequin mappings.", outcomes };
  } catch (error) {
    console.error(safeErrorReason(error, "[mannequins] mapping application failed"));
    return fail(502, { error: "Could not apply mappings. Check GitHub access and try again." });
  }
}
