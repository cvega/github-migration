import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingParts } from "$lib/source/mapping-key";

export const MAX_SOURCE_IDENTITY_LENGTH = 2048;
export function isStorableSourceIdentity(kind: string, value: string) {
  return !kind.startsWith("ghe-migrator:") || mappingParts(value) !== null;
}

export function sourceIdentityText(kind: string, key: string) {
  return kind.startsWith("ghe-migrator:")
    ? (mappingParts(key)?.name ?? "unrecognized identity")
    : key;
}

// Only the admitted source scopes a key. GitLab may advertise an external origin
// different from its API in the repository row of this same prepared archive.
export function reportedKey(
  kind: string,
  api: string,
  raw: string,
  publicBase?: string,
): string | null {
  const base = api.replace(/\/(?:rest\/api\/1\.0|api\/v4)\/?$/, "");
  const cloud = api === BITBUCKET_CLOUD_API_URL;
  const gitlab = kind.includes("gitlab");
  const team = kind.endsWith(":team");
  const prefixes = cloud
    ? ["https://bitbucket.org"]
    : gitlab
      ? [base, publicBase]
      : [base, URL.parse(base)?.origin];
  const prefix = prefixes
    .filter((p): p is string => !!p && raw.startsWith(`${p}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!prefix) return null;
  const path = raw.slice(prefix.length + 1);
  try {
    let name: string | undefined;
    if (cloud) name = (team ? /^([\w.-]+\/groups\/[\w.-]+)$/ : /^([\w:-]+)$/).exec(path)?.[1];
    else if (gitlab && team) name = /^groups\/([\w.-]+(?:\/[\w.-]+)*)\/?$/.exec(path)?.[1];
    else if (gitlab) name = /^(?:users\/)?([\w.-]+)\/?$/.exec(path)?.[1];
    else if (team) {
      // bbs-exporter writes the group name as a form query: spaces are + and literal plus is %2B.
      name = /^admin\/groups\/view\?name=([^&#]+)#[\w-]+$/.exec(path)?.[1]?.replaceAll("+", " ");
    } else name = /^users\/([^/?#]+)\/?$/.exec(path)?.[1];
    return name ? mappingKey(api, decodeURIComponent(name)) : null;
  } catch {
    return null;
  }
}
