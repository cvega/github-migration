import { stringify } from "csv-stringify/sync";
import type { BatchMigrationRequest, CreateMigrationRequest } from "$lib/migrate/types";
import { classifyGhesPeople } from "$lib/server/application/identity-mappings/classify-people";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import {
  type ProfileRunSelection,
  selectedRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { mappingSource } from "$lib/source/mapping-key";
import { groupedImportProvider } from "$lib/source-provider";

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
  const rows = selectedRepositoryIdentities(provider, api, [...paths], runs);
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
  return { teams, status } as const;
}

function admittedPeople(people: People, approvals?: ReadonlyMap<string, string>) {
  const assignedPeople: [string, string][] = [];
  const policyPeople: [string, string][] = [];
  let missing = 0;
  const rows = people.map((p) => {
    const { sourceIdentity, login, result, targetLogin } = p;
    const editable =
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
    assignedPeople: assignedPeople.length ? assignedPeople : undefined,
    people: rows,
  };
}

export async function profileDecisions(
  body: BatchMigrationRequest | CreateMigrationRequest,
  runs: ProfileRunSelection | undefined = body.profileRunId,
  assigned?: { revalidate: () => void; approvals?: ReadonlyMap<string, string> },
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
  const classified = await classifyGhesPeople(
    target.id,
    body.targetOrg,
    { provider, apiUrl: api },
    paths,
    runs,
    undefined,
    assigned?.revalidate,
  );
  assigned?.revalidate();
  const { teams: keys, status } = undecidedTeams(
    target.apiUrl,
    body.targetOrg,
    provider,
    api,
    paths,
    runs,
  );
  const teams = keys.size;
  const complete = classified.status === "exact" && status === "exact";
  const { missing, ...admitted } = admittedPeople(classified.people, assigned?.approvals);
  const left = peopleWhoLeft(
    classified.people,
    mappingSource(provider, api),
    new URL(target.apiUrl).host,
  );
  const manual =
    missing || teams
      ? `${countPeople(missing)} and ${teams} ${teams === 1 ? "team" : "teams"} in this batch need a decision`
      : null;
  const message = left && left.mode !== "ghost" ? left.heading : manual;
  return {
    ...admitted,
    coverage: { people: classified.status, teams: status },
    decisions: {
      complete,
      message,
      left,
      manual: left ? manual : undefined,
      lookupUnavailable: classified.people.some((p) => p.result === "unavailable") || undefined,
    },
  };
}
