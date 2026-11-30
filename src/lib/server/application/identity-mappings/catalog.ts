import { error } from "@sveltejs/kit";
import {
  canKeepSeparate,
  isReservedGhesLogin,
  suggestedSeparateLogin,
} from "$lib/migrate/ghes-decisions";
import { evidenceGroupRule } from "$lib/migrate/ghes-evidence";
import {
  isMannequinTargetAuthAvailable,
  mannequinTargetCredentialError,
} from "$lib/server/application/mannequins";
import { getMigrationTargetProfile, getMigrationTargetProfiles } from "$lib/server/core/targets";
import { getSameDirectory } from "$lib/server/migrate/database/identity-groups";
import {
  type IdentityMapping,
  listInstanceIdentityMappings,
  listOrganizationIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { isIdentitySourceKind } from "$lib/server/migrate/identity-input";
import {
  ghesSourceName,
  sourceIdentityDisplay,
  sourceIdentityRef,
} from "$lib/server/migrate/source-identity";

function selectedOrganization(url: URL, organizations: string[]): string | null {
  const requested = url.searchParams.get("org");
  if (requested && organizations.includes(requested)) return requested;
  return organizations[0] ?? null;
}

type TargetProfile = ReturnType<typeof getMigrationTargetProfiles>[number];

/**
 * What the editor may suggest for a GHES user, from its recognized source
 * login only: the `<login>-<source>` login to keep it separate, and whether
 * GitHub reserves its login. Teams are only merged, so they get neither, and
 * anything unrecognized suggests nothing.
 */
export function ghesSuggestion(mapping: Pick<IdentityMapping, "sourceKind" | "sourceIdentity">) {
  const kind = mapping.sourceKind;
  const name = canKeepSeparate(kind) ? ghesSourceName(kind, mapping.sourceIdentity) : null;
  if (name === null) return { suggestedSeparate: null, reservedLogin: false };
  const source = kind.includes("bitbucket") ? "bitbucket" : "gitlab";
  return {
    suggestedSeparate: suggestedSeparateLogin(name, source),
    reservedLogin: isReservedGhesLogin(name),
  };
}

/**
 * The client-safe row for a stored mapping. The source key is an exact
 * reported URL that can carry a token, so the page gets only its safe display
 * and the opaque ref that forms post back. `targetOrg` is null for a GHES user
 * decision, which applies to the whole instance; `organization` is the
 * configured organization its forms post, which the server resolves to the
 * same instance-wide row.
 */
function mappingRow(profile: TargetProfile, organization: string, mapping: IdentityMapping) {
  const display = sourceIdentityDisplay(mapping.sourceKind, mapping.sourceIdentity);
  return {
    targetId: profile.id,
    host: new URL(profile.webUrl).host,
    targetOrg: mapping.targetOrg,
    organization,
    sourceKind: mapping.sourceKind,
    sourceRef: sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity),
    sourceLabel: display.label,
    sourceRecognized: display.recognized,
    targetLogin: mapping.targetLogin,
    decision: mapping.decision,
    status: mapping.status,
    approvedBy: mapping.approvedBy,
    // The evidence group a name preflight put this identity in, in the words the review stage uses.
    evidenceGroup: mapping.evidenceGroup ? evidenceGroupRule(mapping.evidenceGroup).label : null,
    ...ghesSuggestion(mapping),
  };
}

type MappingRow = ReturnType<typeof mappingRow>;

/** Saved approvals and pending GHES decisions among one scope's stored mappings. */
function splitScope(
  profile: TargetProfile,
  organization: string,
  mappings: IdentityMapping[],
): { approved: MappingRow[]; pending: MappingRow[] } {
  const rows = mappings
    .filter((mapping) => isIdentitySourceKind(mapping.sourceKind))
    .map((mapping) => mappingRow(profile, organization, mapping));
  return {
    approved: rows.filter((mapping) => mapping.status === "approved"),
    // Unmapped mannequins stay on their own attribution flow.
    pending: rows.filter(
      (mapping) => mapping.status === "unmapped" && mapping.sourceKind.startsWith("ghe-migrator:"),
    ),
  };
}

/**
 * One target's scopes: its instance-wide GHES user decisions first, listed
 * once whichever organization is selected, then each organization's own team
 * merges and mannequin mappings.
 */
function targetScopes(profile: TargetProfile, selectedOrganization: string | null) {
  const formOrganization = selectedOrganization ?? profile.organizations[0];
  if (!formOrganization) return [];
  return [
    {
      organization: null,
      ...splitScope(profile, formOrganization, listInstanceIdentityMappings(profile.apiUrl)),
    },
    ...profile.organizations.map((organization) => ({
      organization,
      ...splitScope(
        profile,
        organization,
        listOrganizationIdentityMappings(profile.apiUrl, organization),
      ),
    })),
  ];
}

/**
 * Approved mappings everywhere, and the GHES users and teams an import found
 * without a decision for the selected destination only: the selected target's
 * pending users, whose decisions cover the instance, and the selected
 * organization's pending teams. The same team can be pending in two
 * organizations, so other scopes are counted, not listed, and each row names
 * its scope.
 */
function listedMappings(
  targets: TargetProfile[],
  selected: { target: string; organization: string | null },
) {
  const identityMappings: MappingRow[] = [];
  const pendingElsewhere = [];
  for (const profile of targets) {
    const isSelected = profile.id === selected.target;
    for (const scope of targetScopes(profile, isSelected ? selected.organization : null)) {
      identityMappings.push(...scope.approved);
      if (isSelected && (scope.organization ?? selected.organization) === selected.organization)
        identityMappings.push(...scope.pending);
      else if (scope.pending.length > 0)
        pendingElsewhere.push({
          target: profile.id,
          organization: scope.organization,
          host: new URL(profile.webUrl).host,
          count: scope.pending.length,
        });
    }
  }
  return { identityMappings, pendingElsewhere };
}

/** The statement as Mappings shows it: whether it is on and who made it. */
function sameDirectoryStatement(targetApiUrl: string) {
  const { enabled, updatedBy } = getSameDirectory(targetApiUrl);
  return { enabled, updatedBy };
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
    // Null for a GHEC target, which has mannequins and no name preflight.
    sameDirectory: target.platform === "ghes" ? sameDirectoryStatement(target.apiUrl) : null,
    error: credentialError,
  };
}
