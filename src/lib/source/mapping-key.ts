import { getSourceProviderAdapter, sourceBaseUrl } from "$lib/source-provider";
import { BITBUCKET_CLOUD_API_URL } from "./editions";

// Scope is the admitted API endpoint, including its instance context and port.
export function mappingKey(api: string, name: string): string {
  const url = URL.parse(api);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Choose a configured source.");
  if (
    !name ||
    name !== name.trim() ||
    !name.isWellFormed() ||
    /[?#\\\p{Cc}]/u.test(name) ||
    name.includes("://")
  )
    throw new Error("Enter a source username or group name.");
  return JSON.stringify([url.href, name]);
}

export function mappingParts(key: string): { api: string; name: string } | null {
  try {
    const [api, name] = JSON.parse(key);
    return typeof api === "string" && typeof name === "string" && mappingKey(api, name) === key
      ? { api, name }
      : null;
  } catch {
    return null;
  }
}

export function mappingSource(kind: string, api: string): string {
  if (kind === "github") {
    const label = getSourceProviderAdapter("github").sourcePlatform(api).displayName;
    return `${label} · ${new URL(sourceBaseUrl(api)).host}`;
  }
  const provider = kind.includes("gitlab")
    ? "GitLab"
    : api === BITBUCKET_CLOUD_API_URL
      ? "Bitbucket Cloud"
      : "Bitbucket Data Center";
  const url = new URL(api);
  return `${provider} · ${url.host}${url.pathname.replace(/\/(?:rest\/api\/1\.0|api\/v4|2\.0)\/?$/, "").replace(/\/$/, "")}${url.protocol === "http:" ? " (HTTP)" : ""}`;
}
