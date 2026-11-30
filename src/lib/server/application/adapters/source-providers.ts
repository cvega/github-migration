/**
 * Server-side half of the source provider registry: the rules that depend on
 * server configuration (credentials, the configured connection URL, archive
 * transport and GHES execution settings). Provider presentation, identity
 * syntax and route support live in the client-safe `$lib/source-provider`
 * registry; credentials never leave the provider configuration modules.
 */
import {
  getFormDefaults,
  getGitHubSourceConfig,
  isSourceAuthAvailable,
} from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import { type ConfigIssue, collectConfigIssues } from "$lib/server/core/config-issue";
import {
  getGhesArchiveConfigIssues,
  getGhesTargetConfigIssues,
} from "$lib/server/core/ghes-target";
import { normalizeGitHubApiUrl } from "$lib/server/core/github";
import { getBitbucketSftpIssues } from "$lib/server/source/bitbucket/archive";
import { normalizeBitbucketServerApiUrl } from "$lib/server/source/bitbucket/client";
import { bitbucketCloudIdentityCollector } from "$lib/server/source/bitbucket/cloud-identity-evidence";
import {
  getActiveBitbucketSourceConfig,
  getBitbucketServerSourceClient,
} from "$lib/server/source/bitbucket/config";
import { bitbucketIdentityCollector } from "$lib/server/source/bitbucket/identity-evidence";
import { getGitLabArchiveStorageIssues } from "$lib/server/source/gitlab/archive";
import { normalizeGitLabApiUrl } from "$lib/server/source/gitlab/client";
import { getGitLabSourceClient, getGitLabSourceConfig } from "$lib/server/source/gitlab/config";
import { gitLabIdentityCollector } from "$lib/server/source/gitlab/identity-evidence";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import type { SourceIdentityCollector } from "$lib/source/identity-evidence";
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
  /** Settings that give the dashboard server credentials for this source. */
  sourceAuthSettings: string[];
  /** Whether server credentials for this source are configured. */
  serverAuthAvailable(): boolean;
  /** URL of the configured source connection that grants name, or "" when none is valid. */
  grantSourceApiUrl(): string;
  /**
   * Normalize the source URL of a migration request. A blank URL means the
   * server-configured source, except that GitHub request credentials default to
   * the public API instead.
   */
  resolveSourceApiUrl(requested: string, hasRequestCredentials: boolean): string;
  /** Rejection when a server-credential migration names a source other than the configured one. */
  configuredSourceUrlError(effectiveSourceApiUrl: string): string | null;
  /** Null when a GHEC migration needs no archive transport from the dashboard. */
  ghecArchive: GhecArchiveTransport | null;
  /** GHES execution settings that are missing or invalid; null when GHES is not an execution route. */
  ghesConfigIssues: ((targetProfileId: string) => ConfigIssue[]) | null;
  /**
   * Reads the users and groups a repository brings to a GHES import, with the
   * evidence this source's edition reports; null when GHES is not a route.
   */
  identityCollector: (() => SourceIdentityCollector) | null;
}

const PUBLIC_GITHUB_API_URL = "https://api.github.com";

const github: ServerSourceProviderAdapter = {
  sourceAuthSettings: [
    "GH_SOURCE_PAT",
    "GH_SOURCE_APP_ID",
    "GH_SOURCE_APP_PRIVATE_KEY",
    "GH_SOURCE_APP_INSTALLATION_ID",
  ],
  serverAuthAvailable: isSourceAuthAvailable,
  grantSourceApiUrl: () => getGitHubSourceConfig().apiUrl,
  resolveSourceApiUrl: (requested, hasRequestCredentials) => {
    const serverUrl = hasRequestCredentials ? "" : getFormDefaults().sourceApiUrl;
    return normalizeGitHubApiUrl(requested || serverUrl || PUBLIC_GITHUB_API_URL);
  },
  configuredSourceUrlError: (effective) =>
    effective === normalizeGitHubApiUrl(getFormDefaults().sourceApiUrl || PUBLIC_GITHUB_API_URL)
      ? null
      : "Source API URL must match the server-configured source when using server credentials",
  ghecArchive: null,
  ghesConfigIssues: null,
  identityCollector: null,
};

const gitlab: ServerSourceProviderAdapter = {
  sourceAuthSettings: ["GITLAB_SOURCE_API_URL", "GITLAB_SOURCE_PAT"],
  serverAuthAvailable: () => getGitLabSourceConfig().authAvailable,
  grantSourceApiUrl: () => getGitLabSourceConfig().apiUrl,
  resolveSourceApiUrl: (requested) =>
    normalizeGitLabApiUrl(requested || getGitLabSourceConfig().apiUrl),
  configuredSourceUrlError: (effective) =>
    effective === getGitLabSourceConfig().apiUrl
      ? null
      : "Source API URL must match the server-configured GitLab source",
  ghecArchive: {
    code: "gitlab-archive-storage-missing",
    summary: "GitLab migration archive storage is not configured",
    issues: getGitLabArchiveStorageIssues,
  },
  ghesConfigIssues: (targetProfileId) => getGhesTargetConfigIssues(targetProfileId, "gitlab"),
  identityCollector: () => gitLabIdentityCollector(getGitLabSourceClient()),
};

const bitbucketServer: ServerSourceProviderAdapter = {
  get sourceAuthSettings() {
    return config.sources.bitbucket.edition() === "cloud"
      ? [
          "BITBUCKET_CLOUD_WORKSPACE",
          "BITBUCKET_CLOUD_EMAIL",
          "BITBUCKET_CLOUD_API_TOKEN",
          "BITBUCKET_CLOUD_TOKEN_EXPIRES_AT",
        ]
      : ["BITBUCKET_SERVER_URL", "BITBUCKET_SERVER_USERNAME", "BITBUCKET_SERVER_PASSWORD"];
  },
  serverAuthAvailable: () => getActiveBitbucketSourceConfig().authAvailable,
  grantSourceApiUrl: () => getActiveBitbucketSourceConfig().apiUrl,
  resolveSourceApiUrl: (requested) =>
    config.sources.bitbucket.edition() === "cloud" &&
    (!requested || requested === BITBUCKET_CLOUD_API_URL)
      ? BITBUCKET_CLOUD_API_URL
      : normalizeBitbucketServerApiUrl(requested || getActiveBitbucketSourceConfig().apiUrl, {
          allowInsecureHttp: config.sources.bitbucket.allowInsecureHttp(),
        }),
  configuredSourceUrlError: (effective) =>
    effective === getActiveBitbucketSourceConfig().apiUrl
      ? null
      : "Source API URL must match the server-configured Bitbucket source",
  get ghecArchive(): GhecArchiveTransport {
    if (config.sources.bitbucket.edition() === "cloud")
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
  ghesConfigIssues: (targetProfileId) =>
    config.sources.bitbucket.edition() === "cloud"
      ? getGhesArchiveConfigIssues(targetProfileId)
      : getGhesTargetConfigIssues(targetProfileId, "bitbucket-server"),
  identityCollector: () =>
    config.sources.bitbucket.edition() === "cloud"
      ? bitbucketCloudIdentityCollector()
      : bitbucketIdentityCollector(getBitbucketServerSourceClient()),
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
