import { error } from "@sveltejs/kit";
import { isInstanceWideDecision, isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import {
  isMannequinTargetAuthAvailable,
  mannequinTargetCredentialError,
} from "$lib/server/application/mannequins";
import { config } from "$lib/server/core/config";
import { getListedTarget, getListedTargets } from "$lib/server/core/target-list";
import {
  type IdentityMapping,
  listInstanceIdentityMappings,
  listOrganizationIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { savedReclaimStatuses } from "$lib/server/migrate/database/reclaim-observations";
import { isIdentitySourceKind } from "$lib/server/migrate/identity-input";
import { latestSourceReports } from "$lib/server/profile/database/runs";
import { BITBUCKET_CLOUD_API_URL, sourceEditionLabel } from "$lib/source/editions";
import { mappingParts, mappingSource } from "$lib/source/mapping-key";
import { groupedImportProvider } from "$lib/source-provider";
import { configuredMappingSources, ghesSources } from "./mapping-sources";
import { authorizedRepositories } from "./profile-draft";

function selectedOrganization(url: URL, organizations: string[]): string | null {
  const requested = url.searchParams.get("org");
  if (requested && organizations.includes(requested)) return requested;
  return organizations[0] ?? null;
}

type TargetProfile = ReturnType<typeof getListedTargets>[number];

function sourceOriginLabel(mapping: IdentityMapping) {
  if (!mapping.sourceOrigin) return null;
  // GHES stores the provider in the source kind. GHEC origin-aware reclaims
  // save the source's display label alongside their mannequin kind.
  const kind = mapping.sourceKind;
  const provider =
    kind.includes("gitlab") || mapping.sourceLabel?.startsWith("GitLab")
      ? "gitlab"
      : kind.includes("bitbucket") || mapping.sourceLabel?.startsWith("Bitbucket ")
        ? "bitbucket-server"
        : "github";
  const { label, host } = sourceEditionLabel(provider, mapping.sourceOrigin);
  return `${label} · ${host}`;
}

function mappingRow(profile: TargetProfile, organization: string, mapping: IdentityMapping) {
  const parts = mappingParts(mapping.sourceIdentity);
  return {
    targetId: profile.id,
    host: new URL(profile.webUrl).host,
    targetOrg: mapping.targetOrg,
    organization,
    sourceOrigin: mapping.sourceOrigin,
    sourceOriginLabel: sourceOriginLabel(mapping),
    sourceKind: mapping.sourceKind,
    sourceKey: mapping.sourceIdentity,
    sourceLabel: parts?.name ?? mapping.sourceIdentity,
    sourceDescription: parts
      ? mappingSource(mapping.sourceKind, parts.api)
      : mapping.sourceLabel || mapping.sourceOrigin || null,
    targetLogin: mapping.targetLogin,
    decision: mapping.decision,
    status: mapping.status,
    reservedLogin:
      isInstanceWideDecision(mapping.sourceKind) && !!parts && isReservedGhesLogin(parts.name),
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

function reviewReports(target: TargetProfile, organization: string | null) {
  if (target.platform !== "ghes" || !organization) return [];
  const sources = ghesSources().filter((s) => groupedImportProvider(s.provider, "ghes", s.apiUrl));
  return latestSourceReports(null).filter(
    (r) =>
      sources.some((s) => s.provider === r.sourceProvider && s.apiUrl === r.sourceApiUrl) &&
      authorizedRepositories(r, target, organization, false)?.length,
  );
}

export async function identityMappingSummary(url: URL) {
  const targets = getListedTargets();
  const cloud = getListedTarget("ghec");
  const defaultTarget =
    cloud && mannequinTargetCredentialError(cloud)
      ? targets.find((profile) => profile.platform === "ghes")?.id
      : undefined;
  const target = getListedTarget(url.searchParams.get("target") ?? defaultTarget);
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
    reports: reviewReports(target, organization),
    reclaimStatuses:
      target.platform === "ghec"
        ? Object.fromEntries(
            targetOrganizations.map(
              (org) => [org, savedReclaimStatuses(target.apiUrl, org)] as const,
            ),
          )
        : {},
    targets,
    target,
    identityMappings,
    pendingElsewhere,
    scopes,
    targetOrganizations,
    organization,
    reclaimSources: configuredMappingSources().map(({ provider, origin, label }) => ({
      provider,
      origin,
      label,
    })),
    mappingSources: ghesSources().map(({ provider, apiUrl, origin }) => ({
      provider,
      origin,
      label: mappingSource(provider, apiUrl),
      workspace:
        apiUrl === BITBUCKET_CLOUD_API_URL
          ? (config.sources.bitbucket.cloudWorkspace() ?? "")
          : undefined,
    })),
    targetAuthReady,
    error: credentialError,
  };
}
