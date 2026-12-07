/**
 * The route stage: which sources the server has configured, which destinations
 * each source can migrate to, and whether a destination is ready to run.
 */

import { type MigrationTargetProfile, supportsMigrationTarget } from "$lib/migration-target";
import type { VisibilityPolicy } from "$lib/repository-visibility";
import {
  getMigrationExecutor,
  getSourceProviderAdapter,
  type SourceProvider,
} from "$lib/source-provider";
import type { PageData } from "./$types";
import {
  formIssue,
  type MigrationFormIssue,
  type MigrationValidationState,
} from "./workflow-steps";

export type CapabilityView = {
  sourceProvider: SourceProvider;
  status: "ready" | "blocked" | "unsupported";
  reasons: Array<{ message: string }>;
};

export type TargetProfileView = MigrationTargetProfile & {
  visibility: VisibilityPolicy;
  capabilities: CapabilityView[];
  executionReady: boolean;
  executionReadySources: SourceProvider[];
};

export interface ConfiguredSource {
  namespaces: string[];
  apiUrl: string;
  /** Server credentials are ready for a migration to GHEC or to GHES. */
  ghecReady: boolean;
  ghesReady: boolean;
}

/** Server-configured connection of each source, as the page data reports it. */
export function configuredSources(
  data: Partial<PageData>,
): Record<SourceProvider, ConfiguredSource> {
  return {
    github: {
      namespaces: data.formDefaults?.sourceOrgs ?? [],
      apiUrl: data.formDefaults?.sourceApiUrl ?? "",
      ghecReady: data.sourceAuth?.mode === "github-app" || !!data.sourceAuth?.hasEnvPat,
      ghesReady: false,
    },
    gitlab: {
      namespaces: data.gitlabNamespaces ?? [],
      apiUrl: data.gitlabSourceApiUrl ?? "",
      ghecReady: data.gitlabMigrationReady ?? false,
      ghesReady: data.gitlabSourceAuthReady ?? false,
    },
    "bitbucket-server": {
      namespaces: data.bitbucketProjectKeys ?? [],
      apiUrl: data.bitbucketSourceApiUrl ?? "",
      ghecReady: data.bitbucketMigrationReady ?? false,
      ghesReady: data.bitbucketSourceAuthReady ?? false,
    },
  };
}

/** Whether a destination runs this source's migration, given the source's configured URL. */
export function supportsConfiguredSource(
  source: SourceProvider,
  profile: Pick<TargetProfileView, "platform">,
  configured: ConfiguredSource,
): boolean {
  return supportsMigrationTarget(source, profile.platform, configured.apiUrl || undefined);
}

export function isGhesTarget(profile: Pick<TargetProfileView, "platform"> | undefined): boolean {
  return profile?.platform === "ghes";
}

export function capabilityForSource(
  profile: TargetProfileView | undefined,
  source: SourceProvider | "",
): CapabilityView | undefined {
  return profile?.capabilities?.find((capability) => capability.sourceProvider === source);
}

/**
 * A GHES destination is ready when its capability for this source is; a GHEC
 * destination is ready when its server target credentials are.
 */
export function targetReadyForSource(
  profile: TargetProfileView | undefined,
  source: SourceProvider | "",
): boolean {
  return isGhesTarget(profile)
    ? capabilityForSource(profile, source)?.status === "ready"
    : (profile?.executionReady ?? false);
}

/** Why a destination cannot run this source's migration, or null when it is ready. */
export function targetReadiness(
  source: SourceProvider | "",
  profile: TargetProfileView,
): string | null {
  if (!source) return "source platform required";
  if (!getMigrationExecutor(source, profile.platform)) {
    return `not supported for ${getSourceProviderAdapter(source).displayName}`;
  }
  if (targetReadyForSource(profile, source)) return null;
  return isGhesTarget(profile)
    ? (capabilityForSource(profile, source)?.reasons[0]?.message ??
        "migration configuration required")
    : "target credentials required";
}

/**
 * Why the route picker cannot offer a destination. GHEC credentials can come
 * with the request, so only a GHES destination's server setup blocks the route.
 */
export function targetRouteReadiness(
  source: SourceProvider | "",
  profile: TargetProfileView,
): string | null {
  if (!source) return "Choose a source platform first";
  if (!getMigrationExecutor(source, profile.platform)) {
    return `Not supported for ${getSourceProviderAdapter(source).displayName}`;
  }
  if (!isGhesTarget(profile)) return null;
  const capability = capabilityForSource(profile, source);
  return capability?.status === "ready"
    ? null
    : (capability?.reasons[0]?.message ?? "Migration configuration required");
}

export function validateRouteStep(state: MigrationValidationState): MigrationFormIssue[] {
  if (!state.sourceProvider) {
    return [formIssue("route", "sourceProvider", "Choose a source platform.")];
  }
  if (!state.targetProfileId || !state.targetProfileAvailable) {
    return [formIssue("route", "targetProfileId", "Choose an available destination.")];
  }
  if (!state.targetProfileCompatible) {
    return [
      formIssue(
        "route",
        "targetProfileId",
        "The selected destination does not support this source platform.",
      ),
    ];
  }
  if (!state.targetProfileExecutionReady) {
    return [
      formIssue(
        "route",
        "targetProfileId",
        "The selected destination requires additional migration configuration.",
      ),
    ];
  }
  return [];
}
