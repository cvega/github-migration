import { z } from "zod";
import { teamSlug } from "$lib/migrate/ghes-decisions";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { mappingParts } from "$lib/source/mapping-key";
import {
  getMigrationExecutor,
  getSourceProviderAdapter,
  groupedArchiveIdentity,
} from "$lib/source-provider";
import { listIdentityMappings } from "../database/identity-mappings";
import { profiledTeamGrants } from "../ports/source-runtime";
import { reportedKey } from "../source-identity";
import type { GhesImportJob } from "./job";

const permission = z.enum(["pull", "push", "admin"]);
const record = z.object({
  name: z.string(),
  organization: z.string(),
  permissions: z.array(z.object({ repository: z.string(), access: permission })),
});
const kind = "ghe-migrator:bitbucket-server:team";

export function grantArchiveDigest(m: Migration) {
  const route = getMigrationExecutor(m.sourceProvider, m.targetPlatform, m.sourceApiUrl);
  if (route === "bitbucket-server-ghes") return new Bun.CryptoHasher("sha256");
}

export function missingTeamGrants(
  raw: unknown,
  owner: string,
  name: string,
  observed: ReadonlyMap<string, z.infer<typeof permission>>,
) {
  const parsed = record.safeParse(raw);
  if (!parsed.success || parsed.data.name !== name || parsed.data.organization !== owner) return [];
  const missing = new Map(observed);
  for (const { repository, access } of parsed.data.permissions) {
    // An unexpected or contradictory archive grant makes this comparison inconclusive.
    if (missing.get(repository) !== access) return [];
    missing.delete(repository);
  }
  return [...missing].map(([repository, permission]) => ({ repository, permission }));
}

function repositoryEvidence(member: Migration, repository: string) {
  const { sourceOrg, sourceRepo, sourceApiUrl } = member;
  const base = getSourceProviderAdapter(member.sourceProvider).ghes.archiveBase!(sourceApiUrl);
  const expected = groupedArchiveIdentity["bitbucket-server"](base, sourceOrg, sourceRepo);
  if (expected.repository !== repository) return;
  const options = tryParsePersistedRequestOptions(member.requestOptions);
  if (!options) return;
  const evidence = profiledTeamGrants(
    sourceApiUrl,
    sourceOrg,
    sourceRepo,
    member.startedAt,
    options.profileRunId,
  );
  if (evidence?.kind === "exact") return { ...expected, member, records: evidence.records };
}

function planTeam(
  raw: unknown,
  url: string,
  binding: ReturnType<typeof listIdentityMappings>[number],
  evidence: NonNullable<ReturnType<typeof repositoryEvidence>>[],
) {
  const name = mappingParts(binding.sourceIdentity)?.name;
  const slug = binding.targetLogin;
  if (!name || !slug || (binding.decision === "create" && teamSlug(name) !== slug)) return [];
  const observed = new Map<string, z.infer<typeof permission>>();
  for (const row of evidence) {
    const grants = row.records.filter((g) => g.sourceIdentity === binding.sourceIdentity);
    if (grants.length > 1) return [];
    if (grants[0]) observed.set(row.repository, grants[0].permission);
  }
  const missing = missingTeamGrants(raw, evidence[0]!.owner, name, observed);
  return missing.map(({ repository, permission }) => {
    const { member: m } = evidence.find((row) => row.repository === repository)!;
    return {
      migrationId: m.id,
      sourceApiUrl: m.sourceApiUrl,
      sourceTeam: url,
      sourceRepository: repository,
      decision: binding.decision,
      targetApiUrl: m.targetApiUrl,
      targetOrg: m.targetOrg,
      targetRepo: m.targetRepo,
      targetTeam: slug,
      permission,
    };
  });
}

function projectPlan(
  rows: { member: Migration; repository: string }[],
  teams: Map<unknown, unknown>,
) {
  if (!teams.size) return [];
  const { member } = rows[0]!;
  const evidence = rows.map((row) => repositoryEvidence(row.member, row.repository));
  if (!evidence.every((row) => row !== undefined)) return [];
  const approved = listIdentityMappings(
    member.targetApiUrl,
    member.targetOrg,
    new URL(member.sourceApiUrl).origin,
  ).filter(
    (row) =>
      row.sourceKind === kind && row.status === "approved" && row.targetOrg === member.targetOrg,
  );
  const projectTeams = [...teams.keys()].filter(
    (url): url is string => typeof url === "string" && url.endsWith(`#${member.sourceOrg}`),
  );
  const urls = Map.groupBy(projectTeams, (url) => reportedKey(kind, member.sourceApiUrl, url));
  const bound = approved.filter((binding) => urls.has(binding.sourceIdentity));
  const targets = Map.groupBy(bound, (binding) => binding.targetLogin?.toLowerCase());
  return bound.flatMap((binding) => {
    const matches = urls.get(binding.sourceIdentity)!;
    // Two archived groups merged into one target can carry different grants on the same repo.
    if (matches.length !== 1 || targets.get(binding.targetLogin?.toLowerCase())!.length !== 1)
      return [];
    const url = matches[0]!;
    return planTeam(teams.get(url), url, binding, evidence);
  });
}

export function recordMissingTeamGrants(
  job: GhesImportJob,
  digest: string,
  members: Migration[],
  repositories: string[],
  teams: Map<unknown, unknown>,
) {
  const grouped = Map.groupBy(
    members.map((member, i) => ({ member, repository: repositories[i]! })),
    (row) => row.member.sourceOrg,
  );
  const grants = [...grouped.values()].flatMap((rows) => projectPlan(rows, teams));
  if (grants.length && job.archiveSha256 !== digest)
    throw new Error("Bitbucket grant plan archive checksum changed");
  const stored = grants.length ? JSON.stringify({ archiveSha256: digest, grants }) : null;
  if (
    !getDb()
      .query(`UPDATE ghes_import_jobs SET missing_team_grants = ? WHERE id = ? AND archive_sha256 = ?
    AND phase IN ('archive_ready','archive_review') AND ghes_import_id IS NULL`)
      .run(stored, job.id, job.archiveSha256).changes
  )
    throw new Error("Bitbucket grant plan checkpoint changed");
}
