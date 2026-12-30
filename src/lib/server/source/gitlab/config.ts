import { config } from "$lib/server/core/config";
import type { Hosting } from "$lib/server/core/config/hosting";
import { GitLabClient, normalizeGitLabApiUrl } from "./client";

export interface GitLabSourceConfig {
  apiUrl: string;
  authAvailable: boolean;
}

export class GitLabSourceConfigurationError extends Error {
  constructor() {
    super("GITLAB_SOURCE_URL and GITLAB_SOURCE_TOKEN must be configured for GitLab operations");
    this.name = "GitLabSourceConfigurationError";
  }
}

/** Return non-secret GitLab source configuration for server-rendered UI state. */
export function getGitLabSourceConfig(hosting?: Hosting): GitLabSourceConfig {
  let apiUrl: string;
  try {
    apiUrl = normalizeGitLabApiUrl(config.sources.gitlab.apiUrl(hosting) ?? "");
  } catch {
    return { apiUrl: "", authAvailable: false };
  }
  return {
    apiUrl,
    authAvailable: Boolean(config.sources.gitlab.token(hosting)),
  };
}

/** Build a GitLab client exclusively from GitLab-specific server credentials. */
export function getGitLabSourceClient(
  hosting?: Hosting,
  { reuseProfileReads = false } = {},
): GitLabClient {
  const baseUrl = config.sources.gitlab.apiUrl(hosting)?.trim();
  const token = config.sources.gitlab.token(hosting);
  if (!baseUrl || !token) {
    throw new GitLabSourceConfigurationError();
  }
  return new GitLabClient({ baseUrl, token, reuseProfileReads });
}

/**
 * Upper bound on GitLab API requests (retries and pagination included) that one
 * profile run's metric collection may issue. Sized for roughly ten requests per
 * project at the 10,000-project inventory limit.
 */
export const DEFAULT_GITLAB_PROFILE_REQUEST_BUDGET =
  config.sources.gitlab.defaultProfileRequestBudget;

/** Read the per-profile metric request budget; throws a value-free config issue when invalid. */
export function getGitLabProfileRequestBudget(hosting?: Hosting): number {
  return config.sources.gitlab.profileRequestBudget(hosting);
}
