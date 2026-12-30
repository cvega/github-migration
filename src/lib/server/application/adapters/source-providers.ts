/**
 * Server-side half of the source provider registry: the rules that depend on
 * server configuration (credentials, the configured connection URL, archive
 * transport and GHES execution settings). Provider presentation, identity
 * syntax and route support live in the client-safe `$lib/source-provider`
 * registry; credentials never leave the provider configuration modules.
 */
import { getFormDefaults, getGitHubSourceConfig } from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import type { ConfigVariable } from "$lib/server/core/config/catalog";
import type { Hosting } from "$lib/server/core/config/hosting";
import {
  type ConfigIssue,
  collectConfigIssues,
  missingSourceConnection,
} from "$lib/server/core/config-issue";
import {
  getGhesArchiveConfigIssues,
  getGhesTargetConfigIssues,
} from "$lib/server/core/ghes-target";
import { normalizeGitHubApiUrl } from "$lib/server/core/github";
import type { RepositoryIdentities } from "$lib/server/profile/collection/identity-records";
import { getBitbucketSftpIssues } from "$lib/server/source/bitbucket/archive";
import {
  encodeBitbucketSegment,
  normalizeBitbucketServerApiUrl,
} from "$lib/server/source/bitbucket/client";
import { cloudBranchesReadable } from "$lib/server/source/bitbucket/cloud-inventory";
import {
  getActiveBitbucketSourceConfig,
  getBitbucketServerSourceClient,
} from "$lib/server/source/bitbucket/config";
import { getGitLabArchiveStorageIssues } from "$lib/server/source/gitlab/archive";
import { encodeGitLabPath, normalizeGitLabApiUrl } from "$lib/server/source/gitlab/client";
import { getGitLabSourceClient, getGitLabSourceConfig } from "$lib/server/source/gitlab/config";
import { BITBUCKET_CLOUD_API_URL, matchSourceEdition } from "$lib/source/editions";
import type { SourceProvider } from "$lib/source-provider";

/** Archive transport that a GHEC migration from this source needs configured first. */
interface GhecArchiveTransport {
  code:
    | "gitlab-archive-storage-missing"
    | "bitbucket-sftp-missing"
    | "bitbucket-cloud-storage-missing";
  summary: string;
  issues(): ConfigIssue[];
}

export interface ServerSourceProviderAdapter {
  requiresProjectShareCheck?: boolean;
  dryRunArchiveEvidence?: boolean;
  activeArchivePerson?(api: string, login: string): Promise<boolean>;
  branchesReadable?(
    hosting: Hosting,
    namespace: string,
    name: string,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Settings that give the dashboard server credentials for this source. */
  sourceAuthSettings(hosting?: Hosting): ConfigVariable[];
  /** Hosted services have built-in URLs, even when their settings block is empty. */
  cloudConfigured(): boolean;
  connection(hosting?: Hosting): { apiUrl: string; authAvailable: boolean };
  /**
   * Normalize the source URL of a migration request. A blank URL means the
   * server-configured source, except that GitHub request credentials default to
   * the public API instead.
   */
  resolveSourceApiUrl(requested: string): string;
  /** Null when a GHEC migration needs no archive transport from the dashboard. */
  ghecArchive(hosting?: Hosting): GhecArchiveTransport | null;
  /** GHES execution settings that are missing or invalid; null when GHES is not an execution route. */
  ghesConfigIssues: ((targetProfileId: string, hosting?: Hosting) => ConfigIssue[]) | null;
}

const PUBLIC_GITHUB_API_URL = "https://api.github.com";

const github: ServerSourceProviderAdapter = {
  sourceAuthSettings: (hosting) => {
    const prefix = hosting === "cloud" ? "GITHUB_CLOUD_SOURCE" : "GITHUB_SOURCE";
    return (["TOKEN", "APP_ID", "APP_PRIVATE_KEY", "APP_INSTALLATION_ID"] as const).map(
      (key) => `${prefix}_${key}` as const,
    );
  },
  cloudConfigured: () =>
    getGitHubSourceConfig("cloud").authAvailable ||
    config.sources.github.apiUrl("cloud") !== PUBLIC_GITHUB_API_URL,
  connection: getGitHubSourceConfig,
  resolveSourceApiUrl: (requested) =>
    normalizeGitHubApiUrl(requested || getFormDefaults().sourceApiUrl || PUBLIC_GITHUB_API_URL),
  ghecArchive: () => null,
  ghesConfigIssues: null,
};

const gitlab: ServerSourceProviderAdapter = {
  requiresProjectShareCheck: true,
  dryRunArchiveEvidence: true,
  async activeArchivePerson(api, login) {
    const hosting = matchSourceEdition("gitlab", api)?.hosting;
    if (!hosting) return false;
    const client = getGitLabSourceClient(hosting);
    if (client.apiUrl !== api) return false;
    const { data } = await client.get<unknown>(
      "/users",
      { username: login, per_page: 2 },
      {
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!Array.isArray(data) || data.length !== 1) return false;
    const account: unknown = data[0];
    return (
      !!account &&
      typeof account === "object" &&
      "username" in account &&
      account.username === login &&
      "state" in account &&
      account.state === "active"
    );
  },
  async branchesReadable(hosting, namespace, name, signal) {
    const { data } = await getGitLabSourceClient(hosting).get<unknown>(
      `/projects/${encodeGitLabPath(`${namespace}/${name}`)}/repository/branches`,
      { per_page: 1 },
      { signal },
    );
    return Array.isArray(data);
  },
  sourceAuthSettings: (hosting) =>
    hosting === "cloud"
      ? ["GITLAB_CLOUD_SOURCE_TOKEN"]
      : ["GITLAB_SOURCE_URL", "GITLAB_SOURCE_TOKEN"],
  cloudConfigured: () => Boolean(config.sources.gitlab.token("cloud")),
  connection: getGitLabSourceConfig,
  resolveSourceApiUrl: (requested) =>
    normalizeGitLabApiUrl(requested || config.sources.gitlab.apiUrl() || ""),
  ghecArchive: (hosting) => ({
    code: "gitlab-archive-storage-missing",
    summary: "GitLab migration archive storage is not configured",
    issues: () => getGitLabArchiveStorageIssues(hosting),
  }),
  ghesConfigIssues: (targetProfileId, hosting) =>
    getGhesTargetConfigIssues(targetProfileId, "gitlab", hosting),
};

const bitbucketServer: ServerSourceProviderAdapter = {
  async branchesReadable(hosting, namespace, name, signal) {
    if (hosting === "cloud") return cloudBranchesReadable(namespace, name, signal);
    const project = encodeBitbucketSegment(namespace, "project");
    const repo = encodeBitbucketSegment(name, "repository");
    const page = await getBitbucketServerSourceClient(hosting).get<{ values?: unknown }>(
      `/projects/${project}/repos/${repo}/branches`,
      { limit: 1 },
      { signal },
    );
    return Array.isArray(page?.values);
  },
  sourceAuthSettings(hosting) {
    return (hosting ?? config.sources.bitbucket.edition()) === "cloud"
      ? [
          "BITBUCKET_CLOUD_SOURCE_USERNAME",
          "BITBUCKET_CLOUD_SOURCE_TOKEN",
          "BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT",
        ]
      : ["BITBUCKET_SOURCE_URL", "BITBUCKET_SOURCE_USERNAME", "BITBUCKET_SOURCE_TOKEN"];
  },
  cloudConfigured: () =>
    Boolean(
      config.sources.bitbucket.password("cloud") || config.sources.bitbucket.username("cloud"),
    ),
  connection: getActiveBitbucketSourceConfig,
  resolveSourceApiUrl: (requested) =>
    requested === BITBUCKET_CLOUD_API_URL ||
    (!requested && config.sources.bitbucket.edition() === "cloud")
      ? BITBUCKET_CLOUD_API_URL
      : normalizeBitbucketServerApiUrl(requested || config.sources.bitbucket.url() || "", {
          allowInsecureHttp: config.sources.bitbucket.allowInsecureHttp(),
        }),
  ghecArchive(hosting): GhecArchiveTransport {
    if ((hosting ?? config.sources.bitbucket.edition()) === "cloud")
      return {
        code: "bitbucket-cloud-storage-missing",
        summary: "Bitbucket Cloud archive storage is not configured",
        issues: () => collectConfigIssues([config.archive.directory]),
      };
    return {
      code: "bitbucket-sftp-missing",
      summary: "Bitbucket migration SFTP is not configured",
      issues: getBitbucketSftpIssues,
    };
  },
  ghesConfigIssues: (targetProfileId, hosting) =>
    (hosting ?? config.sources.bitbucket.edition()) === "cloud"
      ? getGhesArchiveConfigIssues(targetProfileId)
      : getGhesTargetConfigIssues(targetProfileId, "bitbucket-server"),
};

const SERVER_SOURCE_PROVIDER_ADAPTERS: Record<SourceProvider, ServerSourceProviderAdapter> = {
  github,
  gitlab,
  "bitbucket-server": bitbucketServer,
};

export function getServerSourceProviderAdapter(
  provider: SourceProvider,
): ServerSourceProviderAdapter {
  return SERVER_SOURCE_PROVIDER_ADAPTERS[provider];
}

export function migrationConnectionError(provider: SourceProvider, apiUrl: string): string | null {
  const edition = matchSourceEdition(provider, apiUrl);
  if (!edition) return "Persisted source API URL is invalid";
  const connection = getServerSourceProviderAdapter(provider).connection(edition.hosting);
  return connection.apiUrl === apiUrl && connection.authAvailable
    ? null
    : missingSourceConnection(provider, edition.hosting, "migration").message;
}

export function projectShareAccess(
  provider: SourceProvider,
  identities?: RepositoryIdentities | null,
) {
  if (!getServerSourceProviderAdapter(provider).requiresProjectShareCheck) return;
  const overlays = identities?.gitLabProjectShares?.overlays;
  if (!overlays || overlays.kind === "unavailable") return "unavailable";
  if (overlays.records.length) return "unsupported";
  // Even a successful traversal cannot rule out groups hidden from the credential.
  if (overlays.kind === "at-least") return "limited";
}
