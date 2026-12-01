import { error } from "@sveltejs/kit";
import { getMigrationTargetClient, getMigrationTargetProfile } from "$lib/server/core/targets";
import { type IdentitySourceKind, validateIdentityInput } from "$lib/server/migrate/identity-input";
import { CloudInventoryClient } from "$lib/server/source/bitbucket/cloud-inventory";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingParts } from "$lib/source/mapping-key";
import { profileRecords } from "./profile-draft";
import { configuredMappingApi, isMappingScope, type MappingTarget } from "./saved";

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
    return {
      name: data.name || data.login,
      detail: `Exists on GHES${data.site_admin ? " · site administrator" : ""}`,
    };
  } catch (cause) {
    if (cause && typeof cause === "object" && "status" in cause && cause.status === 404)
      return null;
    error(502, "Could not check the destination.");
  }
}

export async function lookupMapping(params: URLSearchParams) {
  const target = getMigrationTargetProfile(params.get("target") ?? "");
  const org = params.get("org") ?? "";
  const kind = params.get("sourceKind") ?? "";
  if (
    target?.platform !== "ghes" ||
    !isMappingScope(target, org, kind) ||
    !kind.startsWith("ghe-migrator:")
  )
    error(400, "Choose a configured GHES mapping scope.");
  const name = params.get("name") ?? "";
  const team = kind.endsWith(":team");
  if (params.get("side") === "to") {
    try {
      validateIdentityInput(kind, {
        sourceIdentity: mappingKey(configuredMappingApi(kind), "lookup"),
        targetLogin: name,
        decision: params.get("decision") === "separate" ? "separate" : "map",
      });
    } catch {
      error(400, "Enter a valid destination name.");
    }
    return destination(target, org, team, name);
  }
  if (params.get("side") === "people") {
    if (
      kind !== "ghe-migrator:bitbucket-server" ||
      configuredMappingApi(kind) !== BITBUCKET_CLOUD_API_URL
    )
      error(400, "Choose the configured Bitbucket Cloud workspace.");
    return cloudPeople(target, org, name, params.has("account"));
  }
  return profileMatch(target, org, kind, name);
}

function profileMatch(target: MappingTarget, org: string, kind: IdentitySourceKind, name: string) {
  let key: string;
  try {
    key = mappingKey(configuredMappingApi(kind), name);
  } catch {
    return null;
  }
  const { records, status } = profileRecords(target, org, kind);
  const match = records.get(key);
  if (!match) return null;
  const projects = [
    ...new Set(Array.from(match.repositories, (path) => path.slice(0, path.lastIndexOf("/")))),
  ];
  const count = match.repositories.size;
  const detail = kind.endsWith(":team")
    ? `in ${projects[0]}${projects.length > 1 ? ` and ${projects.length - 1} more projects` : ""}`
    : `active in ${status === "exact" ? "" : "at least "}${count} ${count === 1 ? "repository" : "repositories"}`;
  return { name: match.displayName, detail: `Found in profile · ${detail}` };
}

async function cloudPeople(target: MappingTarget, org: string, name: string, pasted: boolean) {
  const query = name.trim().toLowerCase();
  if (!query) return [];
  const { records, status } = profileRecords(target, org, "ghe-migrator:bitbucket-server");
  const people = [];
  for (const [key, record] of records) {
    if (
      record.accountId !== name &&
      ![record.displayName, record.nickname].some((value) => value?.toLowerCase().includes(query))
    )
      continue;
    const count = record.activeRepositories?.size;
    const activity =
      count === undefined
        ? ""
        : `active in ${status === "exact" ? "" : "at least "}${count} ${count === 1 ? "repository" : "repositories"}`;
    people.push({
      identity: mappingParts(key)!.name,
      name: record.displayName,
      detail: [record.nickname, activity].filter(Boolean).join(" · "),
    });
  }
  if (people.length || !pasted) return people;
  try {
    const member = await new CloudInventoryClient().workspaceAccount(name);
    return member ? [member] : [];
  } catch {
    error(502, "Could not check this account ID.");
  }
}
