import { BITBUCKET_CLOUD_REPO_SLUG } from "$lib/source/editions";
import type { SourceProvider } from "$lib/source/types";
import {
  getSourceProjectIdentity,
  getSourceProviderAdapter,
  isNamespaceInScope,
  isSourceProvider,
} from "$lib/source-provider";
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

/** Namespaces the server credentials of each provider are limited to; empty means unrestricted. */
const CONFIGURED_SOURCE_NAMESPACES: Record<SourceProvider, () => string[]> = {
  github: () => getFormDefaults().sourceOrgs,
  gitlab: () => config.sources.gitlab.namespaces(),
  "bitbucket-server": () => config.sources.bitbucket.projectKeys(),
};

// A Cloud workspace is a credential boundary even for connection-wide profile access.
function requiredWorkspace(provider: SourceProvider): string | undefined {
  const bindings: Partial<Record<SourceProvider, string>> =
    config.sources.bitbucket.edition() === "cloud"
      ? { "bitbucket-server": config.sources.bitbucket.cloudWorkspace() ?? "" }
      : {};
  return bindings[provider];
}
function configuredSourceNamespaces(provider: SourceProvider): string[] {
  return CONFIGURED_SOURCE_NAMESPACES[provider]();
}

function isInConfiguredScope(provider: SourceProvider, namespace: string, configured: string[]) {
  return configured.some((scope) => isNamespaceInScope(provider, namespace, scope));
}

/** Server source credentials may reach only repositories in the configured namespaces. */
function sourceScopeError(provider: SourceProvider, input: CredentialScopeInput): string | null {
  if (input.sourceToken || input.sourceApp) return null;
  const configured = configuredSourceNamespaces(provider);
  for (const repository of sourceRepositories(input)) {
    let namespace: string;
    try {
      if (typeof repository !== "string") throw new TypeError();
      namespace = getSourceProjectIdentity(provider, repository).namespace;
    } catch {
      return "Invalid source repository path for server credentials";
    }
    const workspace = requiredWorkspace(provider);
    if (workspace !== undefined) {
      if (namespace !== workspace) return "Bitbucket Cloud workspace is outside configured scope";
      if (!BITBUCKET_CLOUD_REPO_SLUG.test(repository.slice(namespace.length + 1)))
        return "Invalid Bitbucket Cloud repository slug";
    }
    if (configured.length && !isInConfiguredScope(provider, namespace, configured)) {
      const subject = getSourceProviderAdapter(provider).presentation.migrationScopeSubject;
      return `${subject} '${namespace}' is not configured for server credentials`;
    }
  }
  return null;
}

/** Server target credentials may reach only the target profile's configured organizations. */
function targetScopeError(input: CredentialScopeInput): string | null {
  if (input.targetToken || input.targetApp || typeof input.targetOrg !== "string") return null;
  const targetOrg = input.targetOrg;
  const targetProfileId =
    typeof input.targetProfileId === "string" ? input.targetProfileId : undefined;
  const configured =
    getMigrationTargetProfile(targetProfileId)?.organizations ?? getFormDefaults().targetOrgs;
  if (
    configured.length > 0 &&
    !configured.some((org) => org.toLowerCase() === targetOrg.toLowerCase())
  ) {
    return `Target organization '${targetOrg}' is not configured for server credentials`;
  }
  return null;
}

export function validateCredentialScope(input: CredentialScopeInput): string | null {
  return sourceScopeError(getInputSourceProvider(input), input) ?? targetScopeError(input);
}

export function validateProfileCredentialScope(
  sourceProvider: SourceProvider,
  namespace: string,
): string | null {
  const workspace = requiredWorkspace(sourceProvider);
  if (workspace !== undefined)
    return namespace === workspace ? null : "Bitbucket Cloud workspace is outside configured scope";
  if (config.sources.profile.connectionScope().includes(sourceProvider)) return null;
  const configured = configuredSourceNamespaces(sourceProvider);
  if (configured.length === 0 || isInConfiguredScope(sourceProvider, namespace, configured)) {
    return null;
  }
  const subject = getSourceProviderAdapter(sourceProvider).presentation.profileScopeSubject;
  return `${subject} '${namespace}' is not configured for server credentials`;
}
