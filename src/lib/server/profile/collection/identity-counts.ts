import type {
  IdentityCounts,
  NumericObservation,
  SourceNamespaceInventory,
} from "$lib/source/types";

import type { RepositoryIdentities } from "./identity-records";

const missing = { kind: "unavailable", reason: "not-reported" } as const;

function distinct(
  collections: RepositoryIdentities["teams"][],
  coverage: NumericObservation,
): NumericObservation {
  if (coverage.kind === "unavailable") return coverage;
  const seen = new Set<string>();
  let complete = coverage.kind === "exact";
  let failure: Extract<NumericObservation, { kind: "unavailable" }> | undefined;
  for (const observation of collections) {
    if (observation.kind !== "exact") complete = false;
    if (observation.kind === "unavailable") failure = observation;
    else for (const record of observation.records) seen.add(record.sourceIdentity);
  }
  if (failure && !seen.size) return failure;
  return { kind: complete ? "exact" : "at-least", value: seen.size };
}

function counts(
  repositories: RepositoryIdentities[],
  coverage: NumericObservation,
): IdentityCounts {
  return {
    people: distinct(
      repositories.map((repo) => repo.people),
      coverage,
    ),
    teams: distinct(
      repositories.map((repo) => repo.teams),
      coverage,
    ),
  };
}

/** Nested GitLab groups contribute to the administrator total only. */
export function withIdentityCounts(
  inventory: SourceNamespaceInventory,
  bySourceId: ReadonlyMap<string, RepositoryIdentities>,
): SourceNamespaceInventory {
  const all: RepositoryIdentities[] = [];
  const direct: RepositoryIdentities[] = [];
  const projects = inventory.projects.map((project) => {
    const identities = bySourceId.get(project.sourceId) ?? { people: missing, teams: missing };
    all.push(identities);
    if (project.path.slice(0, project.path.lastIndexOf("/")) === inventory.namespace)
      direct.push(identities);
    return { ...project, identityCounts: counts([identities], { kind: "exact", value: 1 }) };
  });
  return {
    ...inventory,
    projects,
    identityCounts: {
      all: counts(all, inventory.projectCount),
      direct: counts(direct, inventory.projectCount),
    },
  };
}
