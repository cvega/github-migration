import { getGitHubSourceConfig } from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import { missingSourceConnection } from "$lib/server/core/config-issue";
import { getActiveBitbucketSourceConfig } from "$lib/server/source/bitbucket/config";
import { getGitLabSourceConfig } from "$lib/server/source/gitlab/config";
import { matchSourceEdition, normalizeEditionApiUrl } from "$lib/source/editions";
import type { SourceProvider } from "$lib/source-provider";

const connections = {
  github: getGitHubSourceConfig,
  gitlab: getGitLabSourceConfig,
  "bitbucket-server": getActiveBitbucketSourceConfig,
};

export function resolveProfileConnection(provider: SourceProvider, requested?: unknown) {
  const configured = connections[provider];
  const raw = requested === undefined ? configured().apiUrl : requested;
  const edition = typeof raw === "string" && matchSourceEdition(provider, raw);
  const hosting = edition ? edition.hosting : "self-hosted";
  const failure = () => missingSourceConnection(provider, hosting, "profile");
  if (!edition) throw failure();
  const connection = configured(hosting);
  if (!connection.authAvailable) throw failure();
  const options = {
    allowInsecureHttp:
      edition.id === "bitbucket-dc" && config.sources.bitbucket.allowInsecureHttp(),
  };
  try {
    const apiUrl = normalizeEditionApiUrl(provider, raw, options);
    if (apiUrl === connection.apiUrl) return { apiUrl, hosting };
  } catch {
    // Do not expose a malformed configured or requested URL.
  }
  throw failure();
}

export function selectedProfileConnection(provider: SourceProvider, requested: unknown) {
  return requested === undefined ? undefined : resolveProfileConnection(provider, requested);
}
