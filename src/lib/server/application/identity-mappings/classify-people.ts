import { isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import { validateCredentialScope } from "$lib/server/core/credential-scope";
import { peopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import { getMigrationTargetClient, requireMigrationTargetProfile } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import {
  type ProfileRunSelection,
  selectedRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import type { SourcePersonState } from "$lib/source/person-state";
import { type Candidate, userCandidates } from "./profile-draft";

type Source = { provider: "gitlab" | "bitbucket-server"; apiUrl: string };
type Person = {
  login?: string;
  displayName: string;
  email?: string;
  sourceState: SourcePersonState;
};

export function selectedPeople(
  source: Source,
  repositories: ReadonlySet<string>,
  runs: ProfileRunSelection | undefined,
  readiness: boolean,
) {
  const rows = selectedRepositoryIdentities(
    source.provider,
    source.apiUrl,
    [...repositories],
    runs,
  );
  const records = new Map<string, Person>();
  let complete = rows.length === repositories.size;
  let observed = false;
  for (const row of rows) {
    const people = row?.people;
    if (people?.kind !== "exact") complete = false;
    if (!people || people.kind === "unavailable") continue;
    observed = true;
    for (const person of people.records) {
      const previous = records.get(person.sourceIdentity);
      // A stored unknown may already represent contradictory explicit sightings.
      const sighting = readiness && people.kind !== "exact" ? "unknown" : person.sourceState;
      const state = previous && previous.sourceState !== sighting ? "unknown" : sighting;
      records.set(person.sourceIdentity, {
        email: person.email,
        login: person.login,
        displayName: person.displayName,
        sourceState: state ?? "unknown",
      });
    }
  }
  const status = !observed ? "unavailable" : complete ? "exact" : "at-least";
  return { records, status } as const;
}

function classifyUnmapped(
  login: string | undefined,
  sourceState: SourcePersonState,
  candidate: Candidate | null | undefined,
  policy: ReturnType<typeof peopleWhoLeftPolicy>,
  readiness: boolean,
) {
  if (!login || isReservedGhesLogin(login)) return { result: "needs-choice" } as const;
  if (
    readiness &&
    sourceState === "unknown" &&
    ((policy === "ghost" && candidate === undefined) ||
      (policy === "suspended" && candidate?.suspended))
  )
    return { result: "unavailable" } as const;
  if (candidate === null) return { result: "unavailable" } as const;
  if (candidate)
    return {
      result: "same-login",
      targetLogin: candidate.login,
      suspended: !!candidate.suspended,
    } as const;
  if (sourceState !== "left") return { result: "needs-choice" } as const;
  if (policy === "ghost") return { result: "ghost", targetLogin: "ghost" } as const;
  return { result: policy === "suspended" ? "needs-suspended-account" : "choose-policy" } as const;
}

function admittedTarget(
  targetId: string,
  org: string,
  source: Source,
  repositories: ReadonlySet<string>,
) {
  const target = requireMigrationTargetProfile(targetId);
  const scopeError = validateCredentialScope({
    sourceProvider: source.provider,
    sourceApiUrl: source.apiUrl,
    repos: [...repositories],
    targetProfileId: target.id,
    targetOrg: org,
  });
  if (target.platform !== "ghes" || scopeError)
    throw new Error("Choose an admitted GHES migration scope.");
  return target;
}

/** Classify the caller's admitted batch without saving decisions or starting work. */
export async function classifyGhesPeople(
  targetId: string,
  org: string,
  source: Source,
  repositories: ReadonlySet<string>,
  runs?: ProfileRunSelection,
  readiness?: { revalidate: () => void },
  revalidate = readiness?.revalidate,
  archivePeople?: ReturnType<typeof selectedPeople>,
) {
  const target = admittedTarget(targetId, org, source, repositories);
  const kind = `ghe-migrator:${source.provider}` as const;
  const { records, status } =
    archivePeople ?? selectedPeople(source, repositories, runs, !!readiness);
  const approved = new Map(
    listIdentityMappings(target.apiUrl, org, new URL(source.apiUrl).origin)
      .filter((row) => row.sourceKind === kind && row.status === "approved" && row.targetLogin)
      .map((row) => [row.sourceIdentity, row.targetLogin]),
  );
  const wanted = Array.from(records).flatMap(([key, { login }]) =>
    !approved.has(key) && login && !isReservedGhesLogin(login) ? [login] : [],
  );
  let matches: Awaited<ReturnType<typeof userCandidates>> | undefined;
  try {
    if (wanted.length) {
      const client = getMigrationTargetClient(target);
      matches = await userCandidates(target, client, wanted, revalidate);
    }
  } catch {
    // Only a completed directory traversal can establish absence.
  }
  const policy = peopleWhoLeftPolicy(target);
  const people = Array.from(records, ([sourceIdentity, record]) => {
    const login = record.login;
    const targetLogin = approved.get(sourceIdentity);
    const match = matches && login ? matches.get(login.toLowerCase()) : null;
    // Launch requires complete batch coverage. Dry runs use the sightings of this identity.
    const state = readiness || status === "exact" ? record.sourceState : "unknown";
    const decision = targetLogin
      ? { result: "approved" as const, targetLogin }
      : classifyUnmapped(login, state, match, policy, !!readiness);
    return {
      sourceIdentity,
      sourceState: record.sourceState,
      login,
      displayName: record.displayName,
      email: record.email,
      policySuspended:
        policy === "suspended" &&
        state === "left" &&
        decision.result === "same-login" &&
        decision.suspended,
      ...decision,
    };
  });
  return { people, status };
}
