import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
/**
 * Authoritative registry for provider capabilities, identity syntax, inventory
 * limits, profile capacity lanes, presentation, GHES route support and
 * migration executor selection. UI and server code consume the same adapters
 * so unsupported options are not inferred from URLs or duplicated
 * provider-name checks; `bun run verify provider-rules` rejects comparisons
 * against provider names outside the source modules. Credentials remain owned
 * by the provider-specific server modules, not this registry.
 */

import { matchSourceEdition, SOURCE_EDITIONS, type SourceEdition } from "$lib/source/editions";

export { matchSourceEdition } from "$lib/source/editions";

import { SOURCE_PROVIDERS, type SourceProvider } from "$lib/source/types";
import type { TargetPlatform } from "$lib/target-platform";

export { SOURCE_PROVIDERS, type SourceProvider } from "$lib/source/types";

type SourcePlatformIcon = "mark-github" | "gitlab-logo" | "bitbucket-logo";

export type MigrationExecutor =
  | "github-api"
  | "gitlab-native"
  | "gitlab-ghes"
  | "bitbucket-server-ghes"
  | "bitbucket-cloud-ghes"
  | "bitbucket-cloud-archive"
  | "bitbucket-server-native";

interface SourceProviderCapabilities {
  inventory: boolean;
  planning: boolean;
  migrationExecution: boolean;
  restart: boolean;
  export: boolean;
  migrationMode: boolean;
  skipReleases: boolean;
  directPassthrough: boolean;
  sourceTlsBypass: boolean;
}

/** Profile views offered beyond inventory and planning. */
interface SourceProfileFeatures {
  cutoverChecks?: boolean;
  /** Git analysis of profiled repositories, which also gates their batch admission. */
  repositoryAnalysis: boolean;
  /** Downloadable report of root `.gitattributes` LFS tracking rules. */
  lfsTrackingReport: boolean;
  /** Paged report of recent repository activity. */
  activityReport: boolean;
}

/** How a migration to GitHub Enterprise Server is carried out for this source. */
type GhesRoute =
  | {
      status: "unsupported";
      identityOrigin?: never;
      archiveBase?: never;
      ownerLabel?: never;
      pendingTeamOwnerSlug?: never;
    }
  | {
      status: "supported";
      executor: MigrationExecutor;
      /** Approved mappings are applied before conflicts are read from the archive. */
      archiveBase(apiUrl: string): string;
      identityOrigin: "repository" | "configured";
      ownerLabel: "GitLab group" | "Bitbucket project";
      pendingTeamOwnerSlug?(organization: string, teamUrl: string): string | undefined;
      /** A failed sibling holds the rest of its batch until it is resolved. */
      serializesBatches: boolean;
      /** Operator-facing reason for an exporter that could not write its archive. */
      archiveWriteFailure: string;
    };

/** Text and icons that differ by provider; callers must not branch on the name. */
interface SourceProviderPresentation {
  /** Provider family name used in admission messages. */
  shortName: string;
  initials: string;
  /** Name of the source connection in the new-profile form. */
  connectionName: string;
  icon: SourcePlatformIcon;
  /** One source namespace, as a noun in "One <unit>". */
  namespaceUnit: string;
  /** Label and placeholder of the namespace field in the migration form. */
  namespaceField: string;
  namespacePlaceholder: string;
  /** Prefix a bare repository name is resolved against, as in "<prefix>/". */
  namespacePrefix: string;
  /** Subject of a migration credential-scope rejection. */
  migrationScopeSubject: string;
  /** Subject of a profile credential-scope rejection. */
  profileScopeSubject: string;
  /** Plural noun for discovered namespaces. */
  discoveredNamespaces: string;
  /** Singular and plural noun for inventoried projects. */
  inventoryItem: readonly [singular: string, plural: string];
  /** Enterprise selector of a whole-enterprise profile, or null when none is asked for. */
  cloudEnterpriseField: string | null;
  profileNamespaceField: string;
  /** How a source inventory is laid out: GitLab-style projects or Bitbucket-style repositories. */
  inventoryLayout: "projects" | "repositories";
  /** Source API status shown beside a route, or null for none. */
  apiStatus: "github-rate-limits" | "label" | null;
  /** Source platform in the migration form, by whether its URL is cloud-hosted. */
  formSource: Record<"cloud" | "selfHosted", { label: string; icon: FormSourceIcon }>;
}

type FormSourceIcon = SourcePlatformIcon | "server";

export interface SourceProviderAdapter {
  provider: SourceProvider;
  editions: readonly SourceEdition[];
  displayName: string;
  namespaceLabel: string;
  profileKind: "github-readiness" | "source-inventory";
  profileCapacityKey: string | null;
  inventoryProjectLimit: number | null;
  migrationExecutor: MigrationExecutor | null;
  capabilities: SourceProviderCapabilities;
  profileFeatures: SourceProfileFeatures;
  /** Source lock, archive, and pre-built archive path options of the GitHub importer. */
  sourceArchiveOptions: boolean;
  presentation: SourceProviderPresentation;
  ghes: GhesRoute;
  /** Public API used when no source URL is given, or null when one must be configured. */
  publicApiUrl: string | null;
  /** Whether a configured namespace also scopes its descendant namespaces. */
  scopeIncludesDescendants: boolean;
  /** GitHub platform hosting a source URL; null for sources that are not GitHub. */
  githubPlatform(apiUrl: string | null | undefined): TargetPlatform | null;
  /** Whether the migration form's source URL points at a cloud-hosted source. */
  isCloudSourceUrl(rawUrl: string): boolean;
  /** Web URL of a project from its API identity. */
  projectUrl(apiUrl: string, namespace: string, repository: string): string;
  sourcePlatform(apiUrl: string | null | undefined): {
    label: string;
    displayName: string;
    icon: SourcePlatformIcon;
  };
  isValidNamespace(namespace: string): boolean;
  isValidProjectPath(path: string): boolean;
  isProjectInNamespace(path: string, namespace: string): boolean;
  projectName(path: string): string;
}

function pathSegments(path: string, minimum = 2): string[] | null {
  if (path.length > 2_048) return null;
  const segments = path.split("/");
  if (
    segments.length < minimum ||
    segments.some(
      (segment) =>
        !segment ||
        segment.length > 255 ||
        segment === "." ||
        segment === ".." ||
        /[\s\p{Cc}]/u.test(segment),
    )
  ) {
    return null;
  }
  return segments;
}

const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const BITBUCKET_PROJECT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/;

function githubSourcePlatform(apiUrl: string | null | undefined): {
  label: string;
  displayName: string;
  icon: "mark-github";
} {
  const cloud = getGitHubSourcePlatform(apiUrl) === "ghec";
  return cloud
    ? { label: "GHEC", displayName: "GitHub Enterprise Cloud", icon: "mark-github" }
    : { label: "GHES", displayName: "GitHub Enterprise Server", icon: "mark-github" };
}

const GITHUB_SYSTEM_ORGS = new Set(["actions", "github"]);

export function isGitHubSystemOrganization(login: string, provider: SourceProvider = "github") {
  return provider === "github" && GITHUB_SYSTEM_ORGS.has(login.toLowerCase());
}

export function getGitHubSourcePlatform(apiUrl: string | null | undefined): TargetPlatform {
  return matchSourceEdition("github", apiUrl ?? "")?.hosting === "cloud" ? "ghec" : "ghes";
}

export function sourceBaseUrl(apiUrl: string): string {
  const normalized = apiUrl.replace(/\/+$/, "").replace(/\/api\/v3$/, "");
  return getGitHubSourcePlatform(apiUrl) === "ghec"
    ? normalized.replace("://api.", "://")
    : normalized;
}

function apiWebBaseUrl(apiUrl: string, apiPath: string): string {
  const url = new URL(apiUrl);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith(apiPath) ? path.slice(0, -apiPath.length) : path;
  return url.toString().replace(/\/$/, "");
}

function encodeProjectPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function sourceProjectUrl(
  provider: SourceProvider,
  apiUrl: string,
  namespace: string,
  repository: string,
): string {
  return getSourceProviderAdapter(provider).projectUrl(apiUrl, namespace, repository);
}

function bitbucketProjectPath(path: string): [string, string] | null {
  const segments = pathSegments(path);
  if (segments?.length !== 2 || !BITBUCKET_PROJECT_KEY_RE.test(segments[0]!)) {
    return null;
  }
  return segments as [string, string];
}

const SOURCE_PROVIDER_ADAPTERS: Record<SourceProvider, SourceProviderAdapter> = {
  github: {
    provider: "github",
    editions: SOURCE_EDITIONS.github,
    displayName: "GitHub",
    namespaceLabel: "organization login",
    profileKind: "github-readiness",
    profileCapacityKey: "github",
    inventoryProjectLimit: 10_000,
    migrationExecutor: "github-api",
    capabilities: {
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: true,
      skipReleases: true,
      directPassthrough: true,
      sourceTlsBypass: true,
    },
    profileFeatures: {
      repositoryAnalysis: true,
      lfsTrackingReport: false,
      activityReport: false,
    },
    sourceArchiveOptions: true,
    presentation: {
      shortName: "GitHub",
      initials: "GH",
      connectionName: "GitHub",
      icon: "mark-github",
      namespaceUnit: "organization",
      namespaceField: "Source Org",
      namespacePlaceholder: "org",
      namespacePrefix: "org",
      migrationScopeSubject: "Source organization",
      profileScopeSubject: "Source organization",
      discoveredNamespaces: "GitHub organizations",
      inventoryItem: ["repository", "repositories"],
      cloudEnterpriseField: "Enterprise slug",
      profileNamespaceField: "Organization",
      inventoryLayout: "repositories",
      apiStatus: "github-rate-limits",
      formSource: {
        cloud: { label: "GitHub Enterprise Cloud", icon: "mark-github" },
        selfHosted: { label: "GitHub Enterprise Server", icon: "server" },
      },
    },
    ghes: { status: "unsupported" },
    publicApiUrl: "https://api.github.com",
    scopeIncludesDescendants: false,
    githubPlatform: getGitHubSourcePlatform,
    isCloudSourceUrl: (raw) =>
      matchSourceEdition("github", raw.trim() || "https://api.github.com")?.hosting === "cloud",
    projectUrl: (apiUrl, namespace, repository) =>
      `${sourceBaseUrl(apiUrl)}/${encodeProjectPath(namespace)}/${encodeURIComponent(repository)}`,
    sourcePlatform: githubSourcePlatform,
    isValidNamespace: (namespace) => GITHUB_ORG_RE.test(namespace),
    isValidProjectPath: (path) => pathSegments(path)?.length === 2,
    isProjectInNamespace: (path, namespace) => {
      const owner = pathSegments(path)?.[0];
      return owner ? owner.toLowerCase() === namespace.toLowerCase() : false;
    },
    projectName: (path) => pathSegments(path)?.[1] ?? "",
  },
  gitlab: {
    provider: "gitlab",
    editions: SOURCE_EDITIONS.gitlab,
    displayName: "GitLab",
    namespaceLabel: "namespace path",
    profileKind: "source-inventory",
    profileCapacityKey: "gitlab",
    inventoryProjectLimit: 10_000,
    migrationExecutor: "gitlab-native",
    capabilities: {
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: false,
      skipReleases: false,
      directPassthrough: false,
      sourceTlsBypass: false,
    },
    profileFeatures: {
      cutoverChecks: true,
      repositoryAnalysis: false,
      lfsTrackingReport: false,
      activityReport: false,
    },
    sourceArchiveOptions: false,
    presentation: {
      shortName: "GitLab",
      initials: "GL",
      connectionName: "GitLab",
      icon: "gitlab-logo",
      namespaceUnit: "group",
      namespaceField: "Namespace",
      namespacePlaceholder: "group/subgroup",
      namespacePrefix: "namespace",
      migrationScopeSubject: "GitLab namespace",
      profileScopeSubject: "Namespace",
      discoveredNamespaces: "GitLab groups",
      inventoryItem: ["project", "projects"],
      cloudEnterpriseField: "Top-level group",
      profileNamespaceField: "Group path",
      inventoryLayout: "projects",
      apiStatus: null,
      formSource: {
        cloud: { label: "GitLab", icon: "gitlab-logo" },
        selfHosted: { label: "GitLab", icon: "gitlab-logo" },
      },
    },
    ghes: {
      status: "supported",
      executor: "gitlab-ghes",
      archiveBase: (apiUrl) => apiWebBaseUrl(apiUrl, "/api/v4"),
      identityOrigin: "repository",
      ownerLabel: "GitLab group",
      // GHES uses the exported group URL slug, which can include parent groups.
      pendingTeamOwnerSlug: (organization, teamUrl) =>
        teamUrl.startsWith(`${organization}/teams/`)
          ? /\/groups\/([\w.-]+)$/.exec(organization)?.[1]
          : undefined,
      serializesBatches: true,
      archiveWriteFailure: "GitLab exporter could not write the migration archive",
    },
    publicApiUrl: null,
    scopeIncludesDescendants: true,
    githubPlatform: () => null,
    isCloudSourceUrl: (raw) => matchSourceEdition("gitlab", raw)?.hosting === "cloud",
    projectUrl: (apiUrl, namespace, repository) =>
      `${apiWebBaseUrl(apiUrl, "/api/v4")}/${encodeProjectPath(namespace)}/${encodeURIComponent(repository)}`,
    sourcePlatform: () => ({
      label: "GitLab",
      displayName: "GitLab",
      icon: "gitlab-logo",
    }),
    isValidNamespace: (namespace) => pathSegments(namespace, 1) !== null,
    isValidProjectPath: (path) => pathSegments(path) !== null,
    isProjectInNamespace: (path, namespace) => path.startsWith(`${namespace}/`),
    projectName: (path) => pathSegments(path)?.at(-1) ?? "",
  },
  "bitbucket-server": {
    provider: "bitbucket-server",
    editions: SOURCE_EDITIONS["bitbucket-server"],
    displayName: "Bitbucket Data Center",
    namespaceLabel: "project key",
    profileKind: "source-inventory",
    profileCapacityKey: "bitbucket-server",
    inventoryProjectLimit: 10_000,
    migrationExecutor: "bitbucket-server-native",
    capabilities: {
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: false,
      skipReleases: true,
      directPassthrough: false,
      sourceTlsBypass: false,
    },
    profileFeatures: {
      repositoryAnalysis: false,
      cutoverChecks: true,
      lfsTrackingReport: true,
      activityReport: true,
    },
    sourceArchiveOptions: false,
    presentation: {
      shortName: "Bitbucket",
      initials: "BB",
      connectionName: "Bitbucket Data Center",
      icon: "bitbucket-logo",
      namespaceUnit: "project",
      namespaceField: "Project Key",
      namespacePlaceholder: "PROJECT",
      namespacePrefix: "project",
      migrationScopeSubject: "Bitbucket project key",
      profileScopeSubject: "Project key",
      discoveredNamespaces: "Bitbucket Server projects",
      inventoryItem: ["repository", "repositories"],
      cloudEnterpriseField: null,
      profileNamespaceField: "Project key",
      inventoryLayout: "repositories",
      apiStatus: "label",
      formSource: {
        cloud: { label: "Bitbucket Cloud", icon: "bitbucket-logo" },
        selfHosted: { label: "Bitbucket Server / Data Center", icon: "bitbucket-logo" },
      },
    },
    ghes: {
      status: "supported",
      executor: "bitbucket-server-ghes",
      archiveBase: (apiUrl) => apiWebBaseUrl(apiUrl, "/rest/api/1.0"),
      identityOrigin: "configured",
      ownerLabel: "Bitbucket project",
      serializesBatches: true,
      archiveWriteFailure: "Bitbucket exporter could not write the migration archive",
    },
    publicApiUrl: null,
    scopeIncludesDescendants: false,
    githubPlatform: () => null,
    isCloudSourceUrl: (raw) => matchSourceEdition("bitbucket-server", raw)?.hosting === "cloud",
    projectUrl: (apiUrl, namespace, repository) =>
      apiUrl === BITBUCKET_CLOUD_API_URL
        ? `https://bitbucket.org/${encodeURIComponent(namespace)}/${encodeURIComponent(repository)}`
        : `${apiWebBaseUrl(apiUrl, "/rest/api/1.0")}/projects/${encodeURIComponent(namespace)}/repos/${encodeURIComponent(repository)}`,
    sourcePlatform: (apiUrl) => ({
      label: apiUrl === BITBUCKET_CLOUD_API_URL ? "Bitbucket Cloud" : "Bitbucket Server",
      displayName: apiUrl === BITBUCKET_CLOUD_API_URL ? "Bitbucket Cloud" : "Bitbucket Server",
      icon: "bitbucket-logo",
    }),
    isValidNamespace: (namespace) => BITBUCKET_PROJECT_KEY_RE.test(namespace),
    isValidProjectPath: (path) => bitbucketProjectPath(path) !== null,
    isProjectInNamespace: (path, namespace) => {
      const segments = bitbucketProjectPath(path);
      return segments ? segments[0].toLowerCase() === namespace.toLowerCase() : false;
    },
    projectName: (path) => bitbucketProjectPath(path)?.[1] ?? "",
  },
};

export function isSourceProvider(value: unknown): value is SourceProvider {
  return SOURCE_PROVIDERS.includes(value as SourceProvider);
}

export function getSourceProviderAdapter(provider: SourceProvider): SourceProviderAdapter {
  return SOURCE_PROVIDER_ADAPTERS[provider];
}

export function supportsProfileCutover(provider: SourceProviderAdapter, apiUrl: string): boolean {
  return (
    !!provider.profileFeatures.cutoverChecks &&
    (provider.presentation.inventoryLayout !== "repositories" || !provider.isCloudSourceUrl(apiUrl))
  );
}

/** The adapter for a stored or untrusted provider value, or null when it names none. */
export function findSourceProviderAdapter(value: unknown): SourceProviderAdapter | null {
  return isSourceProvider(value) ? SOURCE_PROVIDER_ADAPTERS[value] : null;
}

/** Whether a configured scope namespace admits `namespace`, compared case-insensitively. */
export function isNamespaceInScope(
  provider: SourceProvider,
  namespace: string,
  scope: string,
): boolean {
  const normalized = namespace.toLowerCase();
  const candidate = scope.toLowerCase();
  return (
    normalized === candidate ||
    (getSourceProviderAdapter(provider).scopeIncludesDescendants &&
      normalized.startsWith(`${candidate}/`))
  );
}

export function getMigrationExecutor(
  provider: SourceProvider,
  targetPlatform: TargetPlatform = "ghec",
  sourceApiUrl?: string,
): MigrationExecutor | null {
  const adapter = getSourceProviderAdapter(provider);
  if (!adapter.capabilities.migrationExecution) return null;
  if (
    sourceApiUrl !== undefined &&
    matchSourceEdition(provider, sourceApiUrl)?.support.status !== "supported"
  )
    return null;
  if (provider === "bitbucket-server" && sourceApiUrl && adapter.isCloudSourceUrl(sourceApiUrl)) {
    if (sourceApiUrl !== BITBUCKET_CLOUD_API_URL) return null;
    return targetPlatform === "ghes" ? "bitbucket-cloud-ghes" : "bitbucket-cloud-archive";
  }
  if (targetPlatform === "ghes") {
    const route = adapter.ghes;
    return route.status === "supported" ? route.executor : null;
  }
  return adapter.migrationExecutor;
}

export function groupedImportProvider(
  provider: SourceProvider,
  platform: TargetPlatform,
  sourceApiUrl: string,
) {
  const executor = getMigrationExecutor(provider, platform, sourceApiUrl);
  if (executor === "gitlab-ghes") return "gitlab" as const;
  if (executor === "bitbucket-server-ghes") return "bitbucket-server" as const;
}

export function supportsGroupedImports(
  provider: SourceProvider,
  platform: TargetPlatform,
  sourceApiUrl: string,
) {
  return !!groupedImportProvider(provider, platform, sourceApiUrl);
}

export function getSourceProjectIdentity(
  provider: SourceProvider,
  path: string,
): { namespace: string; name: string } {
  const adapter = getSourceProviderAdapter(provider);
  if (!adapter.isValidProjectPath(path)) {
    throw new TypeError(`${adapter.displayName} source repository path is invalid`);
  }
  const name = adapter.projectName(path);
  return {
    namespace: path.slice(0, -(name.length + 1)),
    name,
  };
}

export const groupedArchiveIdentity = {
  gitlab(base: string, namespace: string, name: string) {
    const group = namespace.replaceAll("/", "-");
    return {
      bare: `${group}/${name}`,
      repository: `${base}/${group}/${name}`,
      owner: `${base}/groups/${group}`,
    };
  },
  "bitbucket-server"(base: string, namespace: string, name: string) {
    const owner = `${base}/projects/${namespace}`;
    return { bare: `${namespace}/${name}`, repository: `${owner}/repos/${name}`, owner };
  },
};
