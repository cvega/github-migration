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
import { projectShareAccess } from "../adapters/source-providers";
import { classifyGhesPeople } from "../identity-mappings/classify-people";
import { operationResult } from "../operation-result";
import { admittedPeople, undecidedTeams } from "./profile-decisions";

type Profile = ReturnType<typeof selectedRepositoryProfiles>[number];
type Decisions = Map<string, ReturnType<typeof admittedPeople>["people"][number]>;

function peopleCheck(profile: Profile | undefined, decisions: Decisions) {
  const people = profile?.identities?.people;
  let missing = 0;
  let lookupUnavailable = false;
  if (people && people.kind !== "unavailable") {
    for (const record of people.records) {
      const person = decisions.get(record.sourceIdentity);
      if (!person || person.result === "unavailable") lookupUnavailable = true;
      else if (
        person.result !== "assigned" &&
        person.result !== "approved" &&
        person.result !== "ghost" &&
        !person.policySuspended
      )
        missing++;
    }
  }
  return {
    coverage: people?.kind ?? "unavailable",
    missing: !people || people.kind === "unavailable" ? null : missing,
    lookupUnavailable,
  };
}

type Probe = Awaited<ReturnType<typeof probeRepositories>>[number];

function status(
  check: Probe & { shareAccess: ReturnType<typeof projectShareAccess> } & ReturnType<
      typeof profileChecks
    >,
): "ready" | "unavailable" | "blocked" {
  if (
    check.shareAccess === "unsupported" ||
    check.source === "unreadable" ||
    check.targetName === "taken" ||
    check.visibility === "disallowed" ||
    check.people.missing ||
    check.teams.missing
  )
    return "blocked";
  if (
    check.shareAccess === "unavailable" ||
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
  policy: ReturnType<typeof targetVisibility>,
  requested: NonNullable<BatchMigrationRequest["targetRepoVisibility"]>,
  decisions: Decisions,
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
      ? policy.allowed.includes(visibility) &&
        policy.allowed.includes(requested) &&
        (visibility !== "public" || requested === "public")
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

export async function repositoryReadiness(
  body: BatchMigrationRequest,
  target: MigrationTargetProfile,
  api: string,
  runs: ProfileRunSelection | undefined,
  revalidate: () => void,
  assigned?: Map<string, string>,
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
  const org = body.targetOrg;
  const probes = await probeRepositories(items, provider, api, target, org, revalidate);
  revalidate();
  const selected = new Set(paths);
  const source = { provider, apiUrl: api };
  const approvals = () =>
    JSON.stringify(listIdentityMappings(target.apiUrl, org, new URL(api).origin));
  const initial = approvals();
  const { people } = await classifyGhesPeople(target.id, org, source, selected, bound, {
    revalidate,
  });
  revalidate();
  if (initial !== approvals()) throw new Error("Mapping decisions changed");
  const evidence = undecidedTeams(target.apiUrl, org, provider, api, selected, bound);
  const missingTeams = evidence.teams;
  const admitted = admittedPeople(people, evidence.teamFree, assigned);
  const decisions = new Map(admitted.people.map((person) => [person.sourceIdentity, person]));
  const policy = targetVisibility(target);
  const requested = body.targetRepoVisibility ?? policy.preselected;
  const repositories = probes.map((probe) => {
    const profile = byPath.get(probe.sourceRepo);
    const check = {
      ...probe,
      shareAccess: projectShareAccess(provider, profile?.identities),
      ...profileChecks(profile, policy, requested, decisions, missingTeams),
    } as const;
    return {
      ...check,
      status: status(check),
      ...(probe.targetName === "unavailable" && {
        action: `Ask the administrator to verify access to ${body.targetOrg} on GHES with an active organization owner and classic repo scope, then retry.`,
      }),
    };
  });
  return operationResult({ repositories });
}
