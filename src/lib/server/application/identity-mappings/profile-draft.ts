import { isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { validateCredentialScope } from "$lib/server/core/credential-scope";
import type { GitHubClient } from "$lib/server/core/github";
import { parseLinkRelations } from "$lib/server/core/http/link-header";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import type { IdentitySourceKind } from "$lib/server/migrate/identity-input";
import {
  getProfileInventorySummary,
  getProfileRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { latestSourceReports } from "$lib/server/profile/database/runs";
import { isAtlassianAccountId } from "$lib/source/bitbucket-cloud-account";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingParts } from "$lib/source/mapping-key";
import { isNamespaceInScope, type SourceProvider } from "$lib/source-provider";

type Target = MigrationTargetProfile;
type ProfileIdentity = {
  sourceIdentity: string;
  displayName: string;
  login?: string;
  nickname?: string;
  accountId?: string;
};

export function authorizedRepositories(
  run: ReturnType<typeof latestSourceReports>[number],
  target: Target,
  org: string,
  directOnly: boolean,
) {
  const provider = run.sourceProvider;
  const allowed = (path: string) =>
    !validateCredentialScope({
      sourceProvider: provider,
      sourceRepo: path,
      sourceApiUrl: run.sourceApiUrl,
      targetProfileId: target.id,
      targetOrg: org,
    });
  const repos = getProfileRepositoryIdentities(
    run.id,
    directOnly ? run.namespace : undefined,
  ).filter(
    (repo) =>
      isNamespaceInScope(provider, repo.path.slice(0, repo.path.lastIndexOf("/")), run.namespace) &&
      allowed(repo.path),
  );
  return repos.length || allowed(`${run.namespace}/repo`) ? repos : null;
}

type ProfileRecord = {
  name?: string;
  displayName: string;
  repositories: Set<string>;
  nickname?: string;
  accountId?: string;
};

export function profileRecords(
  target: Target,
  org: string,
  kind: IdentitySourceKind,
  source: { provider: SourceProvider; apiUrl: string },
  scopedReports?: ReturnType<typeof latestSourceReports>,
  directOnly = scopedReports !== undefined,
) {
  const { provider, apiUrl: api } = source;
  const teams = kind.endsWith(":team");
  const records = new Map<string, ProfileRecord>();
  let complete = true;
  let applicable = false;
  let observed = false;
  let unavailable = false;
  const reports = (scopedReports ?? latestSourceReports(null)).filter(
    (run) => run.sourceProvider === provider && run.sourceApiUrl === api,
  );
  for (const run of reports) {
    const repos = authorizedRepositories(run, target, org, directOnly);
    if (!repos) continue;
    applicable = true;
    const coverage = getProfileInventorySummary(run.id)?.projectCount;
    if (coverage?.kind !== "exact") complete = false;
    if (coverage?.kind === "exact" && coverage.value === 0) observed = true;
    for (const repo of repos) {
      const observation = teams ? repo.teams : repo.people;
      if (observation.kind !== "exact") complete = false;
      if (observation.kind === "unavailable") unavailable = true;
      else {
        observed = true;
        addRecords(records, kind, observation.records, repo.path);
      }
    }
  }
  const missing = !observed || (unavailable && !records.size);
  const status: "unavailable" | "exact" | "at-least" = missing
    ? "unavailable"
    : complete
      ? "exact"
      : "at-least";
  return {
    records: mappingRecords(api, records),
    applicable,
    status,
  };
}

// Stored profiles group sightings by Bitbucket UUID. Once all repositories
// are counted, use the witnessed account ID for the same user's archive key.
function mappingRecords(api: string, records: Map<string, ProfileRecord>) {
  if (api !== BITBUCKET_CLOUD_API_URL) return records;
  return new Map(
    Array.from(records, ([key, record]) => [
      isAtlassianAccountId(record.accountId) ? mappingKey(api, record.accountId) : key,
      record,
    ]),
  );
}

function addRecords(
  records: Map<string, ProfileRecord>,
  kind: IdentitySourceKind,
  rows: ProfileIdentity[],
  path: string,
) {
  for (const row of rows) {
    const name = kind.endsWith(":team")
      ? (mappingParts(row.sourceIdentity)?.name ?? row.displayName)
      : row.login;
    const record: ProfileRecord = records.get(row.sourceIdentity) ?? {
      displayName: row.displayName,
      repositories: new Set<string>(),
    };
    record.name = name ?? record.name;
    record.nickname ??= row.nickname;
    record.accountId ??= row.accountId;
    record.repositories.add(path);
    records.set(row.sourceIdentity, record);
  }
}

export function profileDraft(
  target: Target,
  org: string,
  kind: IdentitySourceKind,
  source: { provider: SourceProvider; apiUrl: string },
  scopedReports?: ReturnType<typeof latestSourceReports>,
  directOnly = scopedReports !== undefined,
) {
  const { records, status, applicable } = profileRecords(
    target,
    org,
    kind,
    source,
    scopedReports,
    directOnly,
  );
  const origin = new URL(source.apiUrl).origin;
  const mapped: string[] = [];
  for (const saved of listIdentityMappings(target.apiUrl, org, origin)) {
    if (
      saved.sourceKind === kind &&
      saved.status === "approved" &&
      records.delete(saved.sourceIdentity)
    )
      mapped.push(saved.sourceIdentity);
  }
  const rows = Array.from(records, ([identity, { name }]) => {
    const reserved = !kind.endsWith(":team") && !!name && isReservedGhesLogin(name);
    return { sourceIdentity: identity, name, reserved };
  });
  return {
    rows,
    mapped,
    applicable,
    summary:
      status === "unavailable"
        ? ({ status, count: null, reserved: null } as const)
        : ({
            status,
            count: rows.length,
            reserved: rows.filter((row) => row.reserved).length,
          } as const),
  };
}

export type Candidate = { login: string; suspended?: boolean };

export async function confirmedUser(
  client: GitHubClient,
  login: string,
): Promise<Candidate | null> {
  try {
    const { data } = await client.users.getByUsername({ username: login });
    if (data.type !== "User" || data.login.toLowerCase() !== login.toLowerCase()) return null;
    if (!("suspended_at" in data)) return null;
    if (data.suspended_at === null) return { login: data.login };
    if (typeof data.suspended_at === "string" && data.suspended_at.length > 0)
      return { login: data.login, suspended: true };
  } catch {
    // A failed detail read leaves this identity for the operator to decide.
  }
  return null;
}

function nextUsersCursor(header: string, endpoint: URL, since: number) {
  const links = parseLinkRelations(header);
  if (!links) throw new Error("Invalid GHES pagination");
  const next = links.find((link) => link.relations.includes("next"));
  if (!next) return undefined;
  const url = new URL(next.target, endpoint);
  const cursor = Number(url.searchParams.get("since"));
  if (
    url.origin !== endpoint.origin ||
    url.pathname !== endpoint.pathname ||
    !Number.isSafeInteger(cursor) ||
    cursor <= since
  )
    throw new Error("Invalid GHES users cursor");
  return cursor;
}

export async function userCandidates(
  target: Target,
  client: GitHubClient,
  logins: string[],
  revalidate?: () => void,
) {
  const wanted = new Set(logins.map((login) => login.toLowerCase()));
  const candidates = new Map<string, Candidate | null>();
  const endpoint = new URL(`${target.apiUrl.replace(/\/$/, "")}/users`);
  let since: number | undefined;
  while (wanted.size) {
    revalidate?.();
    const page = await client.users.list({ per_page: 100, ...(since ? { since } : {}) });
    for (const user of page.data) {
      const key = user.login.toLowerCase();
      if (!wanted.delete(key)) continue;
      revalidate?.();
      candidates.set(key, user.type === "User" ? await confirmedUser(client, user.login) : null);
    }
    since = nextUsersCursor(page.headers.link ?? "", endpoint, since ?? 0);
    if (!since) break;
  }
  return candidates;
}

export async function draftCsvRows(
  target: Target,
  org: string,
  kind: IdentitySourceKind,
  draft: ReturnType<typeof profileDraft>,
  suggest = true,
) {
  let candidates = new Map<string, Candidate | null>();
  try {
    if (suggest) {
      const client = getMigrationTargetClient(target);
      if (kind.endsWith(":team")) {
        const teams = await client.teams.list({ org, per_page: 100 });
        for (const { slug } of teams.data) candidates.set(slug.toLowerCase(), { login: slug });
      } else
        candidates = await userCandidates(
          target,
          client,
          draft.rows.flatMap(({ name, reserved }) => (name && !reserved ? [name] : [])),
        );
    }
  } catch {
    // An incomplete directory cannot establish a match for the draft.
  }
  return draft.rows.map(({ sourceIdentity, name, reserved }) => {
    const candidate = !reserved && name ? candidates.get(name.toLowerCase()) : undefined;
    return {
      sourceIdentity,
      targetLogin: candidate?.login ?? null,
      decision: "map" as const,
      suggestion: candidate?.suspended ? `Map to @${candidate.login} (suspended)` : undefined,
    };
  });
}
