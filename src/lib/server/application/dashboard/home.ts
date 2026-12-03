import { isCapacityMigrationState } from "$lib/migration-state";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { profileDraft } from "$lib/server/application/identity-mappings/profile-draft";
import { type Grant, listGrants } from "$lib/server/application/self-service/grants";
import { listVisibleJobs } from "$lib/server/application/self-service/visible-jobs";
import { getListedTargets } from "$lib/server/core/target-list";
import { listOrganizationIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { savedReclaimStatuses } from "$lib/server/migrate/database/reclaim-observations";
import { getActiveMigrationCount } from "$lib/server/migrate/database/stats";
import {
  getProfileInventorySummary,
  getProfileRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { latestSourceReports } from "$lib/server/profile/database/runs";
import { getSourceProviderAdapter, supportsProfileCutover } from "$lib/source-provider";
import { ghesSources } from "../identity-mappings/mapping-sources";

type Reports = ReturnType<typeof latestSourceReports>;

const peopleKinds = ["ghe-migrator:gitlab", "ghe-migrator:bitbucket-server"] as const;
type EvidenceStatus = "exact" | "at-least" | "unavailable";

function evidenceStatus(observations: EvidenceStatus[]): EvidenceStatus {
  if (!observations.some((status) => status !== "unavailable")) return "unavailable";
  return observations.every((status) => status === "exact") ? "exact" : "at-least";
}

function profileEvidence(report: Reports[number], scoped: boolean, people: Set<string>) {
  const coverage = getProfileInventorySummary(report.id)?.projectCount;
  const repos = getProfileRepositoryIdentities(report.id, scoped ? report.namespace : undefined);
  const observations = repos.map(({ people: observation }) => {
    if (observation.kind !== "unavailable") {
      for (const person of observation.records)
        people.add(JSON.stringify([report.sourceProvider, person.sourceIdentity]));
    }
    return observation.kind;
  });
  if (!observations.length && coverage?.kind === "exact" && (scoped || coverage.value === 0))
    return "exact";
  const status = evidenceStatus(observations);
  return status === "exact" && coverage?.kind !== "exact" ? "at-least" : status;
}

function profileCounts(reports: Reports, scoped: boolean) {
  const people = new Set<string>();
  const observations = reports.map((report) => profileEvidence(report, scoped, people));
  return { sources: reports.length, people: people.size, status: evidenceStatus(observations) };
}

function approvedTeams(api: string, org: string) {
  return listOrganizationIdentityMappings(api, org)
    .filter((team) => team.status === "approved" && team.sourceKind.endsWith(":team"))
    .map((team) => JSON.stringify([api, org, team.sourceKind, team.sourceIdentity]));
}

function ghesCounts(targets: MigrationTargetProfile[], grants: Grant[] | null, canExport: boolean) {
  const observations: EvidenceStatus[] = [];
  const mapped = new Set<string>();
  const missing = new Set<string>();
  const teams = new Set<string>();
  const exports: { href: string; label: string }[] = [];
  const sources = ghesSources();
  for (const target of targets) {
    for (const org of target.organizations) {
      const scoped = grants?.filter(
        (grant) => grant.targetProfileId === target.id && grant.targetOrg === org,
      );
      if (scoped?.length === 0) continue;
      const reports = scoped && latestSourceReports(scoped);
      if (!scoped) {
        for (const key of approvedTeams(target.apiUrl, org)) teams.add(key);
      }
      for (const source of sources) {
        const sourceKind = `ghe-migrator:${source.provider}` as const;
        const draft = profileDraft(target, org, sourceKind, source, reports);
        if (draft.applicable) observations.push(draft.summary.status);
        const key = (identity: string) => JSON.stringify([target.apiUrl, sourceKind, identity]);
        for (const identity of draft.mapped) mapped.add(key(identity));
        for (const row of draft.rows) missing.add(key(row.sourceIdentity));
        if (canExport && draft.rows.length) {
          const query = new URLSearchParams({
            target: target.id,
            org,
            sourceKind,
            sourceOrigin: source.origin,
            draft: "stored-csv",
          });
          exports.push({
            href: `/mannequins/export?${query}`,
            label: `${target.id} / ${org} · ${source.label}`,
          });
        }
        const teamKind = `${sourceKind}:team` as const;
        if (scoped) {
          for (const identity of profileDraft(target, org, teamKind, source, reports).mapped)
            teams.add(JSON.stringify([target.apiUrl, org, teamKind, identity]));
        }
      }
    }
  }
  return {
    mapped: mapped.size,
    missing: missing.size,
    teams: teams.size,
    exports,
    status: evidenceStatus(observations),
  };
}

function readyToInvite(targets: MigrationTargetProfile[], grants: Grant[] | null) {
  return targets.reduce(
    (count, target) =>
      count +
      target.organizations.reduce((total, org) => {
        if (
          grants &&
          !grants.some((grant) => grant.targetProfileId === target.id && grant.targetOrg === org)
        )
          return total;
        return (
          total +
          Object.values(savedReclaimStatuses(target.apiUrl, org)).filter((status) => status.ready)
            .length
        );
      }, 0),
    0,
  );
}

export function homeSummary(locals: App.Locals) {
  const operator = locals.user?.role === "operator" ? locals.user : null;
  const grants = operator ? listGrants(operator.id) : null;
  const canExport = !operator && (!locals.authEnabled || locals.user?.role === "admin");
  const targets = getListedTargets();
  const enterprise = targets.filter((target) => target.platform === "ghes");
  return {
    canExport,
    profile: profileCounts(latestSourceReports(grants), !!operator),
    mapping: enterprise.length ? ghesCounts(enterprise, grants, canExport) : null,
    readyToInvite: enterprise.length ? 0 : readyToInvite(targets, grants),
    activeMigrations: operator
      ? listVisibleJobs(operator.id).filter((job) => isCapacityMigrationState(job.state)).length
      : getActiveMigrationCount(),
  };
}

// Use the same saved-evidence draft as Home, limited to this report and one destination.
export function profileMapping(
  detail: ReturnType<typeof import("$lib/server/application/profiles/detail").profileDetail>,
) {
  const { run, assignments, inventorySummary } = detail;
  const counts = inventorySummary?.identityCounts;
  const sourceKind = peopleKinds.find((kind) => kind === `ghe-migrator:${run.sourceProvider}`);
  if (
    !sourceKind ||
    !supportsProfileCutover(getSourceProviderAdapter(run.sourceProvider), run.sourceApiUrl) ||
    run.state !== "completed" ||
    counts?.people.kind !== "exact" ||
    counts.teams.kind !== "exact"
  )
    return null;
  const targets = getListedTargets().filter((target) => target.platform === "ghes");
  const [target] = targets;
  const org = target?.organizations[0];
  if (!org || targets.length !== 1 || target.organizations.length !== 1) return null;
  if (
    assignments &&
    !assignments.some(
      (grant) => grant.canMigrate && grant.targetProfileId === target.id && grant.targetOrg === org,
    )
  )
    return null;
  const { id, sourceProvider, sourceApiUrl, org: namespace } = run;
  const source = ghesSources().find(
    (s) => s.provider === sourceProvider && s.apiUrl === sourceApiUrl,
  );
  if (!source) return null;
  const reports = [{ id, sourceProvider, sourceApiUrl, namespace }];
  const people = profileDraft(target, org, sourceKind, source, reports, !!assignments);
  const teams = profileDraft(target, org, `${sourceKind}:team`, source, reports, !!assignments);
  if (
    evidenceStatus([people.summary.status, teams.summary.status]) !== "exact" ||
    people.mapped.length + people.rows.length !== counts.people.value ||
    teams.mapped.length + teams.rows.length !== counts.teams.value
  )
    return null;
  return {
    status: "exact" as const,
    mapped: people.mapped.length,
    total: counts.people.value,
    teamsRemaining: teams.rows.length,
    destination: org,
    href: `/mannequins?${new URLSearchParams({ target: target.id, org })}`,
  };
}
