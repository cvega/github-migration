import { config } from "$lib/server/core/config";
import { GitLabClient, normalizeGitLabApiUrl } from "./client";

export interface GitLabSourceConfig {
  apiUrl: string;
  authAvailable: boolean;
}

export class GitLabSourceConfigurationError extends Error {
  constructor() {
    super("GITLAB_SOURCE_API_URL and GITLAB_SOURCE_PAT must be configured for GitLab operations");
    this.name = "GitLabSourceConfigurationError";
  }
}

/** Return non-secret GitLab source configuration for server-rendered UI state. */
export function getGitLabSourceConfig(): GitLabSourceConfig {
  let apiUrl: string;
  try {
    apiUrl = normalizeGitLabApiUrl(config.sources.gitlab.apiUrl() ?? "");
  } catch {
    return { apiUrl: "", authAvailable: false };
  }
  return {
    apiUrl,
    authAvailable: Boolean(config.sources.gitlab.token()),
  };
}

/** Build a GitLab client exclusively from GitLab-specific server credentials. */
export function getGitLabSourceClient(): GitLabClient {
  const baseUrl = config.sources.gitlab.apiUrl()?.trim();
  const token = config.sources.gitlab.token();
  if (!baseUrl || !token) {
    throw new GitLabSourceConfigurationError();
  }
  return new GitLabClient({ baseUrl, token });
}

/**
 * Upper bound on GitLab API requests (retries and pagination included) that one
 * profile run's metric collection may issue. Sized for roughly ten requests per
 * project at the 10,000-project inventory limit.
 */
export const DEFAULT_GITLAB_PROFILE_REQUEST_BUDGET =
  config.sources.gitlab.defaultProfileRequestBudget;

/** Read the per-profile metric request budget; throws a value-free config issue when invalid. */
export function getGitLabProfileRequestBudget(): number {
  return config.sources.gitlab.profileRequestBudget();
}
