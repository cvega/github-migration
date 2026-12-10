import { error } from "@sveltejs/kit";
import { lookupTargetMember } from "$lib/server/application/mannequins";
import { config } from "$lib/server/core/config";
import { getListedTarget } from "$lib/server/core/target-list";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import {
  type IdentitySourceKind,
  isReclaimLogin,
  validateIdentityInput,
} from "$lib/server/migrate/identity-input";
import { isAtlassianAccountId } from "$lib/source/bitbucket-cloud-account";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingParts } from "$lib/source/mapping-key";
import type { SourceProvider } from "$lib/source-provider";
import { configuredMappingSources, selectedGhesSource } from "./mapping-sources";
import { profileRecords } from "./profile-draft";
import { isMappingScope, type MappingTarget } from "./saved";

async function destination(target: MappingTarget, org: string, team: boolean, name: string) {
  try {
    const client = getMigrationTargetClient(target);
    if (team) {
      const { data } = await client.teams.getByName({ org, team_slug: name });
      const members = data.members_count;
      return {
        name: data.name,
        detail: `Exists in ${org}${members == null ? "" : ` · ${members} members`}`,
      };
    }
    const { data } = await client.users.getByUsername({ username: name });
    if (data.type === "Organization") return null;
    return {
      name: `${data.name || data.login}${"suspended_at" in data && data.suspended_at ? " (suspended)" : ""}`,
      detail: `Exists on GHES${data.site_admin ? " · site administrator" : ""}`,
    };
  } catch (cause) {
    if (cause && typeof cause === "object" && "status" in cause && cause.status === 404)
      return null;
    error(502, "Could not check the destination.");
  }
}

async function reclaimLookup(params: URLSearchParams, target: MappingTarget, org: string) {
  const provider = params.get("provider");
  const source = configuredMappingSources().find(
    (source) => source.provider === provider && source.origin === params.get("sourceOrigin"),
  );
  if (!source) error(400, "Choose a configured source.");
  const name = params.get("name") ?? "";
  if (params.get("side") !== "to") {
    return profileMatch(target, org, "mannequin-login", name, source);
  }
  if (!isReclaimLogin(name)) error(400, "Enter a valid destination name.");
  try {
    const member = await lookupTargetMember(getMigrationTargetClient(target), org, name);
    return member.state === "ready"
      ? { name: member.name ?? name, detail: `Member of ${org}` }
      : null;
  } catch {
    error(502, "Could not check organization membership.");
  }
}

export async function lookupMapping(params: URLSearchParams) {
  const target = getListedTarget(params.get("target") ?? "");
  const org = params.get("org") ?? "";
  const kind = params.get("sourceKind") ?? "";
  if (!target || !isMappingScope(target, org, kind))
    error(400, "Choose a configured mapping scope.");
  if (target.platform === "ghec" && kind === "mannequin-login")
    return reclaimLookup(params, target, org);
  if (!kind.startsWith("ghe-migrator:")) error(400, "Choose a configured GHES mapping scope.");
  const name = params.get("name") ?? "";
  const source = selectedGhesSource(kind, params.get("sourceOrigin"));
  const team = kind.endsWith(":team");
  if (params.get("side") === "to") {
    try {
      validateIdentityInput(kind, {
        sourceIdentity: mappingKey(source.apiUrl, "lookup"),
        targetLogin: name,
      });
    } catch {
      error(400, "Enter a valid destination name.");
    }
    return destination(target, org, team, name);
  }
  if (params.get("side") === "people") {
    if (kind !== "ghe-migrator:bitbucket-server" || source.apiUrl !== BITBUCKET_CLOUD_API_URL)
      error(400, "Choose the configured Bitbucket Cloud workspace.");
    return cloudPeople(target, org, name, source);
  }
  return profileMatch(target, org, kind, name, source);
}

function profileMatch(
  target: MappingTarget,
  org: string,
  kind: IdentitySourceKind,
  name: string,
  source: { provider: SourceProvider; apiUrl: string },
) {
  let key: string;
  try {
    key = mappingKey(source.apiUrl, name);
  } catch {
    return null;
  }
  const { records, status } = profileRecords(target, org, kind, source);
  const match = records.get(key);
  if (!match) return null;
  const projects = profileNamespaces(match.repositories);
  const count = match.repositories.size;
  const detail = kind.endsWith(":team")
    ? `in ${projects[0]}${projects.length > 1 ? ` and ${projects.length - 1} more projects` : ""}`
    : `active in ${status === "exact" ? "" : "at least "}${count} ${count === 1 ? "repository" : "repositories"}`;
  return { name: match.displayName, detail: `Found in profile · ${detail}` };
}

function profileNamespaces(repositories: Set<string>) {
  return [...new Set(Array.from(repositories, (path) => path.slice(0, path.lastIndexOf("/"))))];
}

function cloudPeople(
  target: MappingTarget,
  org: string,
  name: string,
  source: ReturnType<typeof selectedGhesSource>,
) {
  const query = name.trim().toLowerCase();
  if (!query) return [];
  const { records, status } = profileRecords(target, org, "ghe-migrator:bitbucket-server", source);
  const showWorkspaces = !config.sources.bitbucket.cloudWorkspace();
  const people = [];
  for (const [key, record] of records) {
    const matches = isAtlassianAccountId(name)
      ? record.accountId === name
      : [record.displayName, record.nickname].some((value) => value?.toLowerCase().includes(query));
    if (!matches) continue;
    const count = record.repositories.size;
    const seen = `seen in ${status === "exact" ? "" : "at least "}${count} ${count === 1 ? "repository" : "repositories"}`;
    people.push({
      identity: mappingParts(key)!.name,
      name: record.displayName,
      detail: [
        record.nickname,
        showWorkspaces && profileNamespaces(record.repositories).join(", "),
        seen,
      ]
        .filter(Boolean)
        .join(" · "),
    });
  }
  return people;
}
