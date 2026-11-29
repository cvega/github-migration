import { assertPersistableSourceApiUrl, parseSourceApiUrl } from "$lib/source/url";
import type { SourceProvider } from "$lib/source-provider";
import { config } from "./config";

export { parseSourceApiUrl } from "$lib/source/url";

export function parseConfiguredSourceInventory(value: unknown) {
  return parseInventory(value, assertMigrationSourceApiUrl);
}

export function normalizeGitLabApiUrl(
  value: string,
  options: { allowInsecureHttp?: boolean } = {},
): string {
  const url = parseSourceApiUrl(value, {
    label: "GitLab URL",
    requireHttps: options.allowInsecureHttp !== true,
    insecureHttpMessage: "GitLab URL must use HTTPS unless insecure HTTP is explicitly enabled",
  });
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/api/v4") ? path : `${path}/api/v4`;
  return url.toString().replace(/\/$/, "");
}

export function normalizeBitbucketServerApiUrl(
  value: string,
  options: { allowInsecureHttp?: boolean } = {},
): string {
  const url = parseSourceApiUrl(value, {
    label: "Bitbucket Server URL",
    requireHttps: options.allowInsecureHttp !== true,
    insecureHttpMessage:
      "Bitbucket Server URL must use HTTPS unless insecure HTTP is explicitly enabled",
  });
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/rest/api/1.0") ? path : `${path}/rest/api/1.0`;
  return url.toString().replace(/\/$/, "");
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
