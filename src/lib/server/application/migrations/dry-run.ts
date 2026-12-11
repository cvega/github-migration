import type { BatchMigrationRequest } from "$lib/migrate/types";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { targetVisibility } from "$lib/server/core/target-visibility";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import { normalizedBatchRequests } from "$lib/server/migrate/batch-requests";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import {
  type ProfileRunSelection,
  selectedRepositoryProfiles,
} from "$lib/server/profile/database/inventories";
import { groupedImportProvider } from "$lib/source-provider";
import { probeGhesName, probeSourceRepository } from "../adapters/repository-probes";
import { classifyGhesPeople } from "../identity-mappings/classify-people";
import { operationResult } from "../operation-result";
import { undecidedTeams } from "./profile-decisions";

type Profile = ReturnType<typeof selectedRepositoryProfiles>[number];
type People = Awaited<ReturnType<typeof classifyGhesPeople>>["people"];

function peopleCheck(profile: Profile | undefined, decisions: Map<string, People[number]>) {
  const people = profile?.identities?.people;
  let missing = 0;
  let lookupUnavailable = false;
  if (people && people.kind !== "unavailable") {
    for (const record of people.records) {
      const person = decisions.get(record.sourceIdentity);
      if (!person || person.result === "unavailable") lookupUnavailable = true;
      else if (person.result !== "approved" && person.result !== "ghost" && !person.policySuspended)
        missing++;
    }
  }
  return {
    coverage: people?.kind ?? "unavailable",
    missing: !people || people.kind === "unavailable" ? null : missing,
    lookupUnavailable,
  };
}

type Checks = {
  source: Awaited<ReturnType<typeof probeSourceRepository>>;
  targetName: Awaited<ReturnType<typeof probeGhesName>>;
  visibility: "allowed" | "disallowed" | "unavailable";
  people: ReturnType<typeof peopleCheck>;
  teams: { coverage: string; missing: number | null };
};

function status(check: Checks) {
  if (
    check.source === "unreadable" ||
    check.targetName === "taken" ||
    check.visibility === "disallowed" ||
    check.people.missing ||
    check.teams.missing
  )
    return "blocked";
  if (
    check.source === "unavailable" ||
    check.targetName === "unavailable" ||
    check.visibility === "unavailable" ||
    check.people.lookupUnavailable ||
    check.people.coverage !== "exact" ||
    check.teams.coverage !== "exact"
  )
    return "unavailable";
  return "ready";
}

function profileChecks(
  profile: Profile | undefined,
  allowed: readonly string[],
  decisions: Map<string, People[number]>,
  missingTeams: Set<string>,
) {
  const observed = profile?.identities?.teams;
  const teams = {
    coverage: observed?.kind ?? "unavailable",
    missing:
      observed && observed.kind !== "unavailable"
        ? observed.records.filter((t) => missingTeams.has(t.sourceIdentity)).length
        : null,
  };
  const visibility = profile?.visibility;
  return {
    teams,
    people: peopleCheck(profile, decisions),
    visibility: visibility
      ? allowed.includes(visibility)
        ? ("allowed" as const)
        : ("disallowed" as const)
      : ("unavailable" as const),
  };
}

async function probeRepositories(
  items: ReturnType<typeof normalizedBatchRequests>,
  provider: NonNullable<ReturnType<typeof groupedImportProvider>>,
  api: string,
  target: MigrationTargetProfile,
  org: string,
  revalidate: () => void,
) {
  const client = getMigrationTargetClient(target);
  const probes = [];
  for (const { sourceRepo, targetRepo } of items) {
    const source = await probeSourceRepository(provider, api, sourceRepo);
    revalidate();
    const targetName = await probeGhesName(client, org, targetRepo, undefined, revalidate);
    revalidate();
    probes.push({ sourceRepo, targetRepo, source, targetName });
  }
  return probes;
}

async function currentPeopleDecisions(
  target: MigrationTargetProfile,
  org: string,
  source: Parameters<typeof classifyGhesPeople>[2],
  paths: Set<string>,
  bound: ProfileRunSelection,
  revalidate: () => void,
) {
  const approvals = () =>
    JSON.stringify(listIdentityMappings(target.apiUrl, org, new URL(source.apiUrl).origin));
  const initial = approvals();
  const { people } = await classifyGhesPeople(target.id, org, source, paths, bound, revalidate);
  revalidate();
  if (initial !== approvals()) throw new Error("Mapping decisions changed");
  return new Map(people.map((person) => [person.sourceIdentity, person]));
}

export async function repositoryReadiness(
  body: BatchMigrationRequest,
  target: MigrationTargetProfile,
  api: string,
  runs: ProfileRunSelection | undefined,
  revalidate: () => void,
) {
  const provider = groupedImportProvider(body.sourceProvider ?? "github", target.platform, api);
  if (!provider)
    return operationResult(
      { error: "Dry run is unavailable for this migration path." },
      { status: 400 },
    );
  const items = normalizedBatchRequests(body);
  if (new Set(items.map((item) => item.targetRepo.toLowerCase())).size !== items.length)
    return operationResult({ error: "Target repository names must be unique." }, { status: 400 });
  const paths = items.map((item) => item.sourceRepo);
  const profiles = selectedRepositoryProfiles(provider, api, paths, runs);
  const bound = new Map(profiles.map((row) => [row.path, row.runId]));
  const byPath = new Map(profiles.map((row) => [row.path, row]));
  const probes = await probeRepositories(items, provider, api, target, body.targetOrg, revalidate);
  revalidate();
  const selected = new Set(paths);
  const decisions = await currentPeopleDecisions(
    target,
    body.targetOrg,
    { provider, apiUrl: api },
    selected,
    bound,
    revalidate,
  );
  revalidate();
  const { teams: missingTeams } = undecidedTeams(
    target.apiUrl,
    body.targetOrg,
    provider,
    api,
    selected,
    bound,
  );
  const allowed = targetVisibility(target).allowed;
  const repositories = probes.map(({ sourceRepo, targetRepo, source, targetName }) => {
    const profile = byPath.get(sourceRepo);
    const check: Checks = {
      source,
      targetName,
      ...profileChecks(profile, allowed, decisions, missingTeams),
    };
    return {
      sourceRepo,
      targetRepo,
      ...check,
      status: status(check),
      ...(targetName === "unavailable" && {
        action: `Ask the administrator to verify access to ${body.targetOrg} on GHES with an active organization owner and classic repo scope, then retry.`,
      }),
    };
  });
  return operationResult({ repositories });
}
