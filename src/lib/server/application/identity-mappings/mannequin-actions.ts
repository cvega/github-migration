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
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityRef, sourceIdentityText } from "$lib/server/migrate/source-identity";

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

async function applyMannequinMatch(
  client: GitHubClient,
  target: MigrationTargetProfile,
  organization: string,
  match: MannequinMatch | undefined,
  targetLogin: string | null,
  locals: App.Locals,
) {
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
  return (
    await inviteMappedMannequin(client, target, organization, mannequin.id, targetLogin, locals)
  ).outcome;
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
        // GHES user rows are checked too, so only the ref and safe text are returned.
        sourceRef: sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity),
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

export async function applyMappings(data: FormData, locals: App.Locals) {
  const scope = mappingTarget(data);
  if (scope.failure) return scope.failure;
  const { target, organization } = scope;
  const mappings = listIdentityMappings(target.apiUrl, organization).filter(
    (mapping) =>
      mapping.sourceKind.startsWith("mannequin-") &&
      mapping.status === "approved" &&
      mapping.targetLogin,
  );
  if (!mappings.length)
    return fail(400, { error: "No approved mannequin mappings are available." });
  try {
    const client = getTargetMannequinClient(target);
    const mannequins = await listAllOrganizationMannequins(client, organization);
    const matches = matchMannequins(mappings, mannequins);
    const outcomes: Array<{ sourceKind: string; sourceIdentity: string; outcome: string }> = [];
    for (const mapping of mappings) {
      const outcome = await applyMannequinMatch(
        client,
        target,
        organization,
        matches.get(mapping),
        mapping.targetLogin,
        locals,
      );
      outcomes.push({
        sourceKind: mapping.sourceKind,
        sourceIdentity: mapping.sourceIdentity,
        outcome,
      });
    }
    return { success: "Finished processing mannequin mappings.", outcomes };
  } catch (error) {
    console.error(safeErrorReason(error, "[mannequins] mapping application failed"));
    return fail(502, { error: "Could not apply mappings. Check GitHub access and try again." });
  }
}
