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
import { isIdentitySourceKind, sourceIdentityLabel } from "$lib/server/migrate/identity-input";

function selectedOrganization(url: URL, organizations: string[]): string | null {
  const requested = url.searchParams.get("org");
  if (requested && organizations.includes(requested)) return requested;
  return organizations[0] ?? null;
}

/**
 * Approved mappings, plus GHES users and teams an import found already on the
 * target without a decision. Those are listed as pending so an administrator
 * can map them; unmapped mannequins stay on their own attribution flow.
 */
function isListed(mapping: IdentityMapping): boolean {
  return (
    mapping.status === "approved" ||
    (mapping.status === "unmapped" && mapping.sourceKind.startsWith("ghe-migrator:"))
  );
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
  const identityMappings = targets.flatMap((profile) =>
    profile.organizations.flatMap((org) =>
      listIdentityMappings(profile.apiUrl, org)
        .filter((mapping) => isIdentitySourceKind(mapping.sourceKind) && isListed(mapping))
        .map((mapping) => ({
          ...mapping,
          sourceLabel: sourceIdentityLabel(mapping.sourceKind, mapping.sourceIdentity),
          targetId: profile.id,
          host: new URL(profile.webUrl).host,
        })),
    ),
  );

  return {
    targets,
    target,
    identityMappings,
    scopes,
    targetOrganizations,
    organization,
    targetAuthReady,
    error: credentialError,
  };
}
