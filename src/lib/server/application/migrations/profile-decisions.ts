import { stringify } from "csv-stringify/sync";
import { shareMessages } from "$lib/migrate/batch-import-preview";
import type { BatchMigrationRequest, CreateMigrationRequest } from "$lib/migrate/types";
import { classifyGhesPeople } from "$lib/server/application/identity-mappings/classify-people";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import type { RoleSnapshot } from "$lib/server/migrate/database/migrations";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import {
  type ProfileRunSelection,
  selectedRepositoryProfiles,
} from "$lib/server/profile/database/inventories";
import { mappingParts, mappingSource } from "$lib/source/mapping-key";
import { groupedImportProvider } from "$lib/source-provider";
import { getServerSourceProviderAdapter, projectShareAccess } from "../adapters/source-providers";

type People = Awaited<ReturnType<typeof classifyGhesPeople>>["people"];
const countPeople = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

function peopleWhoLeft(people: People, source: string, host: string) {
  const unset = people.filter((p) => p.result === "choose-policy").length;
  if (unset)
    return {
      mode: "unset" as const,
      heading: `${countPeople(unset)} in this batch left the company`,
      host,
    };
  const missing = people.filter((p) => p.result === "needs-suspended-account");
  if (missing.length) {
    const csv = stringify(
      missing.map((p) => [source, p.login, p.displayName, p.email, p.login]),
      {
        header: true,
        columns: ["source", "source username", "name", "email", "GHES login to create"],
        escape_formulas: true,
      },
    );
    return {
      mode: "suspended" as const,
      heading: `${countPeople(missing.length)} who left ${missing.length === 1 ? "needs" : "need"} a suspended account on GHES`,
      host,
      csv,
      existing: people.filter((p) => p.policySuspended).length,
    };
  }
  const ghost = people.filter((p) => p.result === "ghost").length;
  if (ghost)
    return {
      mode: "ghost" as const,
      heading: `${countPeople(ghost)} who left will be mapped to ghost`,
      host,
    };
}

export function undecidedTeams(
  targetApi: string,
  org: string,
  provider: "gitlab" | "bitbucket-server",
  api: string,
  paths: Set<string>,
  runs?: ProfileRunSelection,
  bound?: Map<string, string>,
) {
  const approvedTeams = new Set(
    listIdentityMappings(targetApi, org, new URL(api).origin)
      .filter(
        (row) =>
          row.sourceKind === `ghe-migrator:${provider}:team` &&
          row.status === "approved" &&
          row.targetLogin,
      )
      .map((row) => row.sourceIdentity),
  );
  const profiles = selectedRepositoryProfiles(provider, api, [...paths], runs);
  const rows = profiles.map((row) => row.identities);
  const teams = new Set(
    rows
      .flatMap((row) =>
        row?.teams.kind === "unavailable"
          ? []
          : (row?.teams.records.map((t) => t.sourceIdentity) ?? []),
      )
      .filter((key) => !approvedTeams.has(key)),
  );
  const exact = rows.length === paths.size && rows.every((row) => row?.teams.kind === "exact");
  const observed = rows.some((row) => row && row.teams.kind !== "unavailable");
  const status = exact ? "exact" : observed ? "at-least" : "unavailable";
  // Even an approved merge or create can import the selected person's team membership.
  const teamFree =
    exact && rows.every((row) => row?.teams.kind === "exact" && !row.teams.records.length);
  const shareAccess = bound && selectionShareAccess(provider, paths, bound, profiles);
  const roleSnapshot =
    bound && getServerSourceProviderAdapter(provider).requiresProjectShareCheck
      ? admittedRoles(api, profiles)
      : undefined;
  return { teams, status, teamFree, shareAccess, roleSnapshot } as const;
}

export function admittedPeople(people: People, teamFree: boolean, approvals?: Map<string, string>) {
  const assignedPeople: [string, string][] = [];
  const policyPeople: [string, string][] = [];
  let missing = 0;
  const rows = people.map((p) => {
    const { sourceIdentity, login, result, targetLogin } = p;
    const editable =
      teamFree &&
      !p.policySuspended &&
      p.sourceState !== "left" &&
      (result === "needs-choice" || result === "same-login");
    const approved = editable && approvals?.get(sourceIdentity);
    if (approved) assignedPeople.push([sourceIdentity, approved]);
    else if (result === "ghost" || (result === "same-login" && p.policySuspended))
      policyPeople.push([sourceIdentity, targetLogin]);
    else if (
      result !== "approved" &&
      result !== "choose-policy" &&
      result !== "needs-suspended-account"
    )
      missing++;
    return {
      sourceIdentity,
      login,
      result: approved ? "assigned" : result,
      targetLogin: approved || targetLogin,
      policySuspended: p.policySuspended || undefined,
      editable,
    };
  });
  return {
    policyPeople,
    missing,
    adminRequired: !!approvals && !teamFree && missing > 0,
    assignedPeople: assignedPeople.length ? assignedPeople : undefined,
    people: rows,
  };
}

// Capture the same private observations checked for launch. A newer profile or a
// changed mapping must never supply a different project's grant after enqueue.
function admittedRoles(
  api: string,
  profiles: ReturnType<typeof selectedRepositoryProfiles>,
): RoleSnapshot {
  const byPath = new Map(profiles.map((row) => [row.path, row]));
  return (migration, ownedRun) => {
    const row = byPath.get(`${migration.sourceOrg}/${migration.sourceRepo}`);
    const roles = row?.identities?.gitLabRoles ?? { kind: "unavailable", reason: "not-reported" };
    if (
      !row ||
      migration.sourceApiUrl !== api ||
      (migration.ownerUserId && row.runId !== ownedRun) ||
      (roles.kind !== "unavailable" &&
        roles.records.some((r) => mappingParts(r.sourceIdentity)?.api !== api))
    )
      throw new Error("Profile roles do not match the admitted repository");
    // Destination accounts are resolved by the import's approved mappings only.
    return JSON.stringify({ runId: row.runId, sourceApiUrl: api, path: row.path, roles });
  };
}

function selectionShareAccess(
  provider: Parameters<typeof projectShareAccess>[0],
  paths: Set<string>,
  bound: Map<string, string>,
  current: ReturnType<typeof selectedRepositoryProfiles>,
) {
  const byPath = new Map(current.map((row) => [row.path, row]));
  const states = new Set(
    [...paths].map((path) => {
      const row = byPath.get(path);
      // A newer profile during directory lookup needs its own mapping review.
      return projectShareAccess(
        provider,
        row?.runId === bound.get(path) ? row?.identities : undefined,
      );
    }),
  );
  return (["unsupported", "unavailable", "limited"] as const).find((state) => states.has(state));
}

function launchDecision(
  shareAccess: ReturnType<typeof selectionShareAccess>,
  message: string | null,
) {
  if (!shareAccess) return { message };
  return { shareAccess, message: shareAccess === "limited" ? message : shareMessages[shareAccess] };
}

export async function profileDecisions(
  body: BatchMigrationRequest | CreateMigrationRequest,
  runs: ProfileRunSelection | undefined = body.profileRunId,
  assigned?: { revalidate: () => void; approvals: Map<string, string> },
) {
  if (!body.sourceProvider) return;
  const target = requireMigrationTargetProfile(body.targetProfileId);
  if (target.platform !== "ghes") return;
  const api = resolveEffectiveSourceApiUrl(body);
  const provider = groupedImportProvider(body.sourceProvider, target.platform, api);
  if (!provider) return;
  const paths = new Set(
    "sourceRepo" in body ? [body.sourceRepo] : (body.items?.map((i) => i.sourceRepo) ?? body.repos),
  );
  const selected = selectedRepositoryProfiles(provider, api, [...paths], runs);
  const bound = new Map(selected.map((row) => [row.path, row.runId]));
  const classified = await classifyGhesPeople(
    target.id,
    body.targetOrg,
    { provider, apiUrl: api },
    paths,
    bound,
    undefined,
    assigned?.revalidate,
  );
  assigned?.revalidate();
  const evidence = undecidedTeams(target.apiUrl, body.targetOrg, provider, api, paths, runs, bound);
  const { teams: keys, status, teamFree } = evidence;
  const teams = keys.size;
  const complete = classified.status === "exact" && status === "exact";
  const decisions = admittedPeople(classified.people, teamFree, assigned?.approvals);
  const { missing, adminRequired, ...admitted } = decisions;
  const source = mappingSource(provider, api);
  const left = peopleWhoLeft(classified.people, source, new URL(target.apiUrl).host);
  const manual =
    missing || teams
      ? `${countPeople(missing)} and ${teams} ${teams === 1 ? "team" : "teams"} in this batch need a decision`
      : null;
  const message = adminRequired
    ? "Ask an administrator to approve people. This selection may include team memberships."
    : left && left.mode !== "ghost"
      ? left.heading
      : manual;
  return {
    ...admitted,
    roleSnapshot: evidence.roleSnapshot,
    coverage: { people: classified.status, teams: status },
    decisions: {
      complete,
      ...launchDecision(evidence.shareAccess, message),
      left,
      manual: left ? manual : undefined,
      lookupUnavailable: classified.people.some((p) => p.result === "unavailable") || undefined,
    },
  };
}
