/**
 * The route stage: which sources the server has configured, which destinations
 * each source can migrate to, and whether a destination is ready to run.
 */

import { type MigrationTargetProfile, supportsMigrationTarget } from "$lib/migration-target";
import type { VisibilityPolicy } from "$lib/repository-visibility";
import { matchSourceEdition, type SourceEdition } from "$lib/source/editions";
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
  sourceEdition?: SourceEdition["id"];
  status: "ready" | "blocked" | "unsupported";
  reasons: Array<{ code?: string; message: string }>;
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
  authReady: boolean;
}

/** Server-configured connection of each source, as the page data reports it. */
export function configuredSources(
  data: Partial<PageData>,
): Record<SourceProvider, ConfiguredSource> {
  return {
    github: {
      namespaces: data.formDefaults?.sourceOrgs ?? [],
      apiUrl: data.formDefaults?.sourceApiUrl ?? "",
      authReady: data.sourceAuth?.mode === "github-app" || !!data.sourceAuth?.hasEnvPat,
    },
    gitlab: {
      namespaces: data.gitlabNamespaces ?? [],
      apiUrl: data.gitlabSourceApiUrl ?? "",
      authReady: data.gitlabSourceAuthReady ?? false,
    },
    "bitbucket-server": {
      namespaces: data.bitbucketProjectKeys ?? [],
      apiUrl: data.bitbucketSourceApiUrl ?? "",
      authReady: data.bitbucketSourceAuthReady ?? false,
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
  sourceApiUrl: string,
): CapabilityView | undefined {
  if (!source || !profile) return undefined;
  const edition = matchSourceEdition(source, sourceApiUrl)?.id;
  const candidates = profile.capabilities.filter((entry) => entry.sourceProvider === source);
  return (
    candidates.find((entry) => entry.sourceEdition === edition) ??
    candidates.find((entry) => entry.sourceEdition === undefined)
  );
}

/**
 * A GHES destination is ready when its capability for this source is; a GHEC
 * destination is ready when its server target credentials are.
 */
export function targetReadyForSource(
  profile: TargetProfileView | undefined,
  source: SourceProvider | "",
  sourceApiUrl: string,
): boolean {
  return isGhesTarget(profile)
    ? capabilityForSource(profile, source, sourceApiUrl)?.status === "ready"
    : (profile?.executionReady ?? false);
}

/** Why a destination cannot run this source's migration, or null when it is ready. */
export function targetReadiness(
  source: SourceProvider | "",
  profile: TargetProfileView,
  sourceApiUrl: string,
): string | null {
  if (!source) return "source platform required";
  if (!getMigrationExecutor(source, profile.platform)) {
    return `not supported for ${getSourceProviderAdapter(source).displayName}`;
  }
  if (targetReadyForSource(profile, source, sourceApiUrl)) return null;
  return isGhesTarget(profile)
    ? (capabilityForSource(profile, source, sourceApiUrl)?.reasons[0]?.message ??
        "migration configuration required")
    : "target credentials required";
}

/** Why a compatible destination cannot be chosen on Path. */
export function targetRouteReadiness(
  source: SourceProvider | "",
  profile: TargetProfileView,
  sourceApiUrl: string,
): string | null {
  if (!source) return "Choose a source platform first";
  if (!getMigrationExecutor(source, profile.platform)) {
    return `Not supported for ${getSourceProviderAdapter(source).displayName}`;
  }
  const capability = capabilityForSource(profile, source, sourceApiUrl);
  if (isGhesTarget(profile)) {
    return capability?.status === "ready"
      ? null
      : (capability?.reasons[0]?.message ?? "Migration configuration required");
  }

  if (!profile.executionReady) {
    return (
      capability?.reasons.find((reason) => reason.code === "target-auth-missing")?.message ??
      "Missing GitHub target authentication"
    );
  }
  return (
    capability?.reasons.find((reason) => reason.code !== "source-auth-missing")?.message ?? null
  );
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
