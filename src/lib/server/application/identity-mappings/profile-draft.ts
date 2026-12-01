import { error } from "@sveltejs/kit";
import { isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { configuredGrantSource } from "$lib/server/application/self-service/grants";
import { validateCredentialScope } from "$lib/server/core/credential-scope";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import type { IdentitySourceKind } from "$lib/server/migrate/identity-input";
import {
  exportedSourceIdentity,
  ghesSourceName,
  sourceIdentityRef,
} from "$lib/server/migrate/source-identity";
import {
  getProfileInventorySummary,
  getProfileRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { latestSourceReports } from "$lib/server/profile/database/runs";
import { isNamespaceInScope } from "$lib/source-provider";

type Target = MigrationTargetProfile;
type ProfileIdentity = { sourceIdentity: string; displayName: string; login?: string };

function draftProvider(kind: IdentitySourceKind) {
  if (kind.startsWith("ghe-migrator:gitlab")) return "gitlab";
  if (kind.startsWith("ghe-migrator:bitbucket-server")) return "bitbucket-server";
  error(400, "Choose a GHES identity type.");
}

function authorizedRepositories(
  run: ReturnType<typeof latestSourceReports>[number],
  target: Target,
  org: string,
) {
  const provider = run.sourceProvider;
  const allowed = (path: string) =>
    !validateCredentialScope({
      sourceProvider: provider,
      sourceRepo: path,
      targetProfileId: target.id,
      targetOrg: org,
    });
  const repos = getProfileRepositoryIdentities(run.id).filter(
    (repo) =>
      isNamespaceInScope(provider, repo.path.slice(0, repo.path.lastIndexOf("/")), run.namespace) &&
      allowed(repo.path),
  );
  return repos.length || allowed(`${run.namespace}/repo`) ? repos : null;
}

function profileRecords(target: Target, org: string, kind: IdentitySourceKind) {
  const provider = draftProvider(kind);
  const teams = kind.endsWith(":team");
  const records = new Map<string, string | undefined>();
  const api = configuredGrantSource(provider);
  let complete = true;
  let observed = false;
  let unavailable = false;
  for (const run of latestSourceReports(null)) {
    if (run.sourceProvider !== provider || run.sourceApiUrl !== api) continue;
    const repos = authorizedRepositories(run, target, org);
    if (!repos) continue;
    const coverage = getProfileInventorySummary(run.id)?.projectCount;
    if (coverage?.kind !== "exact") complete = false;
    if (coverage?.kind === "exact" && coverage.value === 0) observed = true;
    for (const repo of repos) {
      const observation = teams ? repo.teams : repo.people;
      if (observation.kind !== "exact") complete = false;
      if (observation.kind === "unavailable") unavailable = true;
      else {
        observed = true;
        addRecords(records, kind, observation.records);
      }
    }
  }
  const missing = !observed || (unavailable && !records.size);
  return { records, status: missing ? "unavailable" : complete ? "exact" : "at-least" };
}

function addRecords(
  records: Map<string, string | undefined>,
  kind: IdentitySourceKind,
  rows: ProfileIdentity[],
) {
  for (const row of rows) {
    const name = kind.endsWith(":team")
      ? (ghesSourceName(kind, row.sourceIdentity) ?? row.displayName)
      : row.login;
    records.set(row.sourceIdentity, name ?? records.get(row.sourceIdentity));
  }
}

// A profile-only key has no saved mapping. Bind its opaque reference to the destination
// and resolve it from currently authorized profile evidence at import time.
function draftRef(target: Target, org: string, kind: IdentitySourceKind, identity: string) {
  return sourceIdentityRef(JSON.stringify([target.apiUrl, org, kind]), identity);
}

export function profileDraftRefs(target: Target, org: string, kind: IdentitySourceKind) {
  return new Map(
    Array.from(profileRecords(target, org, kind).records.keys(), (identity) => [
      draftRef(target, org, kind, identity),
      identity,
    ]),
  );
}

export function profileDraft(target: Target, org: string, kind: IdentitySourceKind) {
  const { records, status } = profileRecords(target, org, kind);
  for (const saved of listIdentityMappings(target.apiUrl, org)) {
    if (saved.sourceKind === kind && saved.status === "approved")
      records.delete(saved.sourceIdentity);
  }
  const rows = Array.from(records, ([identity, name]) => {
    const source = exportedSourceIdentity(kind, identity);
    if (source.sourceIdentity.startsWith("ref:"))
      source.sourceIdentity = `ref:${draftRef(target, org, kind, identity)}`;
    const reserved = !kind.endsWith(":team") && !!name && isReservedGhesLogin(name);
    return { ...source, name, reserved };
  });
  return {
    rows,
    summary:
      status === "unavailable"
        ? { status, count: null, reserved: null }
        : { status, count: rows.length, reserved: rows.filter((row) => row.reserved).length },
  };
}

export async function draftCsvRows(
  target: Target,
  org: string,
  kind: IdentitySourceKind,
  draft: ReturnType<typeof profileDraft>,
) {
  const candidates = new Map<string, string>();
  try {
    const client = getMigrationTargetClient(target);
    const names = kind.endsWith(":team")
      ? (await client.teams.list({ org, per_page: 100 })).data.map((team) => team.slug)
      : (await client.users.list({ per_page: 100 })).data
          .filter((user) => user.type === "User")
          .map((user) => user.login);
    for (const name of names) candidates.set(name.toLowerCase(), name);
  } catch {
    // Suggestions are optional. Missing GHES access leaves every target blank.
  }
  return draft.rows.map(({ name, reserved, ...source }) => ({
    ...source,
    targetLogin: !reserved && name ? (candidates.get(name.toLowerCase()) ?? null) : null,
    decision: "map" as const,
  }));
}
