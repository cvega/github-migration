import { matchSourceEdition, normalizeEditionApiUrl } from "$lib/source/editions";
import {
  assertPersistableSourceApiUrl,
  parseSourceApiUrl,
  validateProviderSourceHost,
} from "$lib/source/url";
import type { SourceProvider } from "$lib/source-provider";
import { config } from "./config";

export function parseConfiguredSourceInventory(value: unknown) {
  return parseInventory(value, assertMigrationSourceApiUrl);
}

export function normalizeGitLabApiUrl(
  value: string,
  options: { allowInsecureHttp?: boolean } = {},
): string {
  return normalizeEditionApiUrl("gitlab", value, options);
}

export function normalizeBitbucketServerApiUrl(
  value: string,
  options: { allowInsecureHttp?: boolean } = {},
): string {
  if (matchSourceEdition("bitbucket-server", value)?.id === "bitbucket-cloud")
    throw new TypeError("Bitbucket Cloud is not a Data Center source");
  return normalizeEditionApiUrl("bitbucket-server", value, options);
}

/**
 * Sources that may be reached over plain HTTP, and only at their configured URL,
 * once an administrator explicitly opts in.
 */
const INSECURE_HTTP_SOURCES: Partial<
  Record<SourceProvider, { allowed(): boolean; configuredUrl(): string; mismatch: string }>
> = {
  "bitbucket-server": {
    allowed: () => config.sources.bitbucket.allowInsecureHttp(),
    configuredUrl: () =>
      normalizeBitbucketServerApiUrl(config.sources.bitbucket.url() ?? "", {
        allowInsecureHttp: true,
      }),
    mismatch: "Source API URL must match the configured Bitbucket Server URL",
  },
};

export function assertMigrationSourceApiUrl(value: string, provider?: SourceProvider): void {
  const url = parseSourceApiUrl(value);
  validateProviderSourceHost(url, provider);
  const insecure =
    provider && Object.hasOwn(INSECURE_HTTP_SOURCES, provider)
      ? INSECURE_HTTP_SOURCES[provider]
      : undefined;
  if (url.protocol === "http:" && insecure?.allowed()) {
    if (value !== insecure.configuredUrl()) throw new TypeError(insecure.mismatch);
    return;
  }
  assertPersistableSourceApiUrl(value);
}

import { parseSourceNamespaceInventory as parseInventory } from "$lib/source/inventory";
