import type { SourceProvider } from "$lib/source/types";
import { getSourceProjectIdentity, isSourceProvider } from "$lib/source-provider";
import { getFormDefaults } from "./auth";
import { config } from "./config";
import { getMigrationTargetProfile } from "./targets";

export interface SourceUrlInput {
  sourceProvider?: unknown;
  sourceToken?: unknown;
  sourceApp?: unknown;
  sourceApiUrl?: unknown;
}

export interface CredentialScopeInput extends SourceUrlInput {
  targetProfileId?: unknown;
  targetToken?: unknown;
  targetApp?: unknown;
  sourceRepo?: unknown;
  repos?: unknown;
  items?: unknown;
  targetOrg?: unknown;
  noSslVerify?: unknown;
  lockSource?: unknown;
  archiveSource?: unknown;
  directPassthrough?: unknown;
  gitArchivePath?: unknown;
  metadataArchivePath?: unknown;
}

export function getInputSourceProvider(input: SourceUrlInput): SourceProvider {
  return isSourceProvider(input.sourceProvider) ? input.sourceProvider : "github";
}

function sourceRepositories(input: CredentialScopeInput): unknown[] {
  const repositories: unknown[] = [];
  if (input.sourceRepo !== undefined) repositories.push(input.sourceRepo);
  if (Array.isArray(input.repos)) {
    repositories.push(...input.repos);
  }
  if (Array.isArray(input.items)) {
    for (const item of input.items) {
      if (item && typeof item === "object" && "sourceRepo" in item) {
        repositories.push(item.sourceRepo);
      }
    }
  }
  return repositories;
}

export function validateCredentialScope(input: CredentialScopeInput): string | null {
  const provider = getInputSourceProvider(input);
  const defaults = getFormDefaults();
  const targetOrg = typeof input.targetOrg === "string" ? input.targetOrg : null;
  const targetProfileId =
    typeof input.targetProfileId === "string" ? input.targetProfileId : undefined;
  const configuredTargetOrgs =
    getMigrationTargetProfile(targetProfileId)?.organizations ?? defaults.targetOrgs;
  const configuredSourceNamespaces =
    provider === "bitbucket-server"
      ? config.sources.bitbucket.projectKeys()
      : provider === "gitlab"
        ? config.sources.gitlab.namespaces()
        : defaults.sourceOrgs;
  if (!input.sourceToken && !input.sourceApp) {
    const allowed = configuredSourceNamespaces.map((org) => org.toLowerCase());
    for (const repository of sourceRepositories(input)) {
      let namespace: string;
      try {
        if (typeof repository !== "string") throw new TypeError();
        namespace = getSourceProjectIdentity(provider, repository).namespace;
      } catch {
        return "Invalid source repository path for server credentials";
      }
      const normalized = namespace.toLowerCase();
      if (
        allowed.length &&
        !allowed.some((scope) =>
          provider === "gitlab"
            ? normalized === scope || normalized.startsWith(`${scope}/`)
            : normalized === scope,
        )
      ) {
        return `${provider === "bitbucket-server" ? "Bitbucket project key" : provider === "gitlab" ? "GitLab namespace" : "Source organization"} '${namespace}' is not configured for server credentials`;
      }
    }
  }
  if (
    !input.targetToken &&
    !input.targetApp &&
    configuredTargetOrgs.length > 0 &&
    targetOrg !== null &&
    !configuredTargetOrgs.some((org) => org.toLowerCase() === targetOrg.toLowerCase())
  ) {
    return `Target organization '${targetOrg}' is not configured for server credentials`;
  }
  return null;
}

export function validateProfileCredentialScope(
  sourceProvider: SourceProvider,
  namespace: string,
): string | null {
  if (config.sources.profile.connectionScope().includes(sourceProvider)) return null;
  const configured = (() => {
    if (sourceProvider === "github") return getFormDefaults().sourceOrgs;
    return sourceProvider === "gitlab"
      ? config.sources.gitlab.namespaces()
      : config.sources.bitbucket.projectKeys();
  })();
  if (configured.length === 0) return null;
  const normalized = namespace.toLowerCase();
  const allowed = configured.some((candidate) => {
    const scope = candidate.toLowerCase();
    return sourceProvider === "gitlab"
      ? normalized === scope || normalized.startsWith(`${scope}/`)
      : normalized === scope;
  });
  return allowed
    ? null
    : `${sourceProvider === "gitlab" ? "Namespace" : sourceProvider === "bitbucket-server" ? "Project key" : "Source organization"} '${namespace}' is not configured for server credentials`;
}
