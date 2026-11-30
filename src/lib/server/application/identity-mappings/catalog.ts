import { error } from "@sveltejs/kit";
import {
  isMannequinTargetAuthAvailable,
  mannequinTargetCredentialError,
} from "$lib/server/application/mannequins";
import { getMigrationTargetProfile, getMigrationTargetProfiles } from "$lib/server/core/targets";
import {
  type IdentityMapping,
  listIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { isIdentitySourceKind } from "$lib/server/migrate/identity-input";
import { sourceIdentityDisplay, sourceIdentityRef } from "$lib/server/migrate/source-identity";

function selectedOrganization(url: URL, organizations: string[]): string | null {
  const requested = url.searchParams.get("org");
  if (requested && organizations.includes(requested)) return requested;
  return organizations[0] ?? null;
}

type TargetProfile = ReturnType<typeof getMigrationTargetProfiles>[number];

/**
 * The client-safe row for a stored mapping. The source key is an exact
 * reported URL that can carry a token, so the page gets only its safe display
 * and the opaque ref that forms post back.
 */
function mappingRow(profile: TargetProfile, host: string, mapping: IdentityMapping) {
  const display = sourceIdentityDisplay(mapping.sourceKind, mapping.sourceIdentity);
  return {
    targetId: profile.id,
    host,
    targetOrg: mapping.targetOrg,
    sourceKind: mapping.sourceKind,
    sourceRef: sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity),
    sourceLabel: display.label,
    sourceRecognized: display.recognized,
    targetLogin: mapping.targetLogin,
    status: mapping.status,
  };
}

/** Saved approvals and pending GHES decisions in one target organization. */
function scopeMappings(profile: TargetProfile, organization: string) {
  const host = new URL(profile.webUrl).host;
  const rows = listIdentityMappings(profile.apiUrl, organization)
    .filter((mapping) => isIdentitySourceKind(mapping.sourceKind))
    .map((mapping) => mappingRow(profile, host, mapping));
  return {
    approved: rows.filter((mapping) => mapping.status === "approved"),
    // Unmapped mannequins stay on their own attribution flow.
    pending: rows.filter(
      (mapping) => mapping.status === "unmapped" && mapping.sourceKind.startsWith("ghe-migrator:"),
    ),
  };
}

/**
 * Approved mappings in every organization, and the GHES users and teams an
 * import found without a decision in the selected organization only. The same
 * team can be pending in two organizations, so the others are counted, not
 * listed, and each row carries its organization.
 */
function listedMappings(
  targets: TargetProfile[],
  selected: { target: string; organization: string | null },
) {
  const identityMappings = [];
  const pendingElsewhere = [];
  for (const profile of targets) {
    for (const organization of profile.organizations) {
      const { approved, pending } = scopeMappings(profile, organization);
      identityMappings.push(...approved);
      if (profile.id === selected.target && organization === selected.organization)
        identityMappings.push(...pending);
      else if (pending.length > 0)
        pendingElsewhere.push({
          target: profile.id,
          organization,
          host: new URL(profile.webUrl).host,
          count: pending.length,
        });
    }
  }
  return { identityMappings, pendingElsewhere };
}

export function identityMappingSummary(url: URL) {
  const targets = getMigrationTargetProfiles();
  const cloud = getMigrationTargetProfile("ghec");
  const defaultTarget =
    cloud && mannequinTargetCredentialError(cloud)
      ? targets.find((profile) => profile.platform === "ghes")?.id
      : undefined;
  const target = getMigrationTargetProfile(url.searchParams.get("target") ?? defaultTarget);
  if (!target) error(400, "The selected target is not configured.");
  const targetOrganizations = target.organizations;
  const organization = selectedOrganization(url, targetOrganizations);
  const targetAuthReady = isMannequinTargetAuthAvailable(target);
  const credentialError = mannequinTargetCredentialError(target);
  const scopes = targets.flatMap((profile) =>
    profile.organizations.map((org) => ({
      target: profile.id,
      platform: profile.platform,
      organization: org,
      host: new URL(profile.webUrl).host,
    })),
  );
  const { identityMappings, pendingElsewhere } = listedMappings(targets, {
    target: target.id,
    organization,
  });

  return {
    targets,
    target,
    identityMappings,
    pendingElsewhere,
    scopes,
    targetOrganizations,
    organization,
    targetAuthReady,
    error: credentialError,
  };
}
