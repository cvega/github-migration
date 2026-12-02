import type { Hosting } from "$lib/server/core/config/hosting";
import {
  BITBUCKET_CLOUD_REPO_SLUG,
  BITBUCKET_CLOUD_WORKSPACE_SLUG,
  matchSourceEdition,
} from "$lib/source/editions";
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
const CONFIGURED_SOURCE_NAMESPACES: Record<SourceProvider, (hosting?: Hosting) => string[]> = {
  github: (hosting) => config.sources.github.organizations(hosting),
  gitlab: (hosting) => config.sources.gitlab.namespaces(hosting),
  "bitbucket-server": (hosting) => config.sources.bitbucket.projectKeys(hosting),
};

const WORKSPACE_OUTSIDE_SCOPE = "Bitbucket Cloud workspace is outside configured scope";

// Undefined identifies other editions. An empty Cloud scope still requires valid slugs.
function configuredWorkspace(provider: SourceProvider, hosting?: Hosting): string | undefined {
  const bindings: Partial<Record<SourceProvider, string>> =
    (hosting ?? config.sources.bitbucket.edition()) === "cloud"
      ? { "bitbucket-server": config.sources.bitbucket.cloudWorkspace() ?? "" }
      : {};
  return bindings[provider];
}

function isInConfiguredScope(provider: SourceProvider, namespace: string, configured: string[]) {
  return configured.some((scope) => isNamespaceInScope(provider, namespace, scope));
}

function notConfiguredError(subject: string, namespace: string): string {
  return `${subject} '${namespace}' is not configured for server credentials`;
}

interface RequestedRepository {
  path: string;
  namespace: string;
}

/** The repository path and its namespace in the provider's own syntax, or null when it does not parse. */
function parseRepository(
  provider: SourceProvider,
  repository: unknown,
): RequestedRepository | null {
  if (typeof repository !== "string") return null;
  try {
    return {
      path: repository,
      namespace: getSourceProjectIdentity(provider, repository).namespace,
    };
  } catch {
    return null;
  }
}

function workspaceAllowed(configured: string, namespace: string): boolean {
  return (
    (!configured || namespace === configured) && BITBUCKET_CLOUD_WORKSPACE_SLUG.test(namespace)
  );
}

/** Even without a workspace restriction, Cloud requests need valid workspace and repository slugs. */
function workspaceScopeError(
  provider: SourceProvider,
  { path, namespace }: RequestedRepository,
  hosting?: Hosting,
): string | null {
  const workspace = configuredWorkspace(provider, hosting);
  if (workspace === undefined) return null;
  if (!workspaceAllowed(workspace, namespace)) return WORKSPACE_OUTSIDE_SCOPE;
  if (!BITBUCKET_CLOUD_REPO_SLUG.test(path.slice(namespace.length + 1)))
    return "Invalid Bitbucket Cloud repository slug";
  return null;
}

function namespaceScopeError(
  provider: SourceProvider,
  namespace: string,
  configured: string[],
): string | null {
  if (!configured.length || isInConfiguredScope(provider, namespace, configured)) return null;
  const subject = getSourceProviderAdapter(provider).presentation.migrationScopeSubject;
  return notConfiguredError(subject, namespace);
}

function repositoryScopeError(
  provider: SourceProvider,
  repository: unknown,
  configured: string[],
  hosting?: Hosting,
): string | null {
  const requested = parseRepository(provider, repository);
  if (!requested) return "Invalid source repository path for server credentials";
  return (
    workspaceScopeError(provider, requested, hosting) ??
    namespaceScopeError(provider, requested.namespace, configured)
  );
}

/** Server source credentials may reach only repositories in the configured namespaces. */
function sourceScopeError(provider: SourceProvider, input: CredentialScopeInput): string | null {
  if (input.sourceToken || input.sourceApp) return null;
  const hosting =
    typeof input.sourceApiUrl === "string"
      ? matchSourceEdition(provider, input.sourceApiUrl)?.hosting
      : undefined;
  const configured = CONFIGURED_SOURCE_NAMESPACES[provider](hosting);
  for (const repository of sourceRepositories(input)) {
    const error = repositoryScopeError(provider, repository, configured, hosting);
    if (error) return error;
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
  hosting?: Hosting,
): string | null {
  const workspace = configuredWorkspace(sourceProvider, hosting);
  if (workspace !== undefined)
    return workspaceAllowed(workspace, namespace) ? null : WORKSPACE_OUTSIDE_SCOPE;
  const configured = CONFIGURED_SOURCE_NAMESPACES[sourceProvider](hosting);
  if (configured.length === 0 || isInConfiguredScope(sourceProvider, namespace, configured)) {
    return null;
  }
  const subject = getSourceProviderAdapter(sourceProvider).presentation.profileScopeSubject;
  return notConfiguredError(subject, namespace);
}
