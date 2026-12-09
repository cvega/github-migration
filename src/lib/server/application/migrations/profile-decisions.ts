import type { BatchMigrationRequest, CreateMigrationRequest } from "$lib/migrate/types";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { selectedRepositoryIdentities } from "$lib/server/profile/database/inventories";
import { getMigrationExecutor } from "$lib/source-provider";

export function profileDecisions(body: BatchMigrationRequest | CreateMigrationRequest) {
  if (!body.sourceProvider) return;
  const target = requireMigrationTargetProfile(body.targetProfileId);
  if (target.platform !== "ghes") return;
  const api = resolveEffectiveSourceApiUrl(body);
  if (getMigrationExecutor(body.sourceProvider, target.platform, api) !== "gitlab-ghes") return;
  const paths = new Set(
    "sourceRepo" in body
      ? [body.sourceRepo]
      : (body.items?.map((item) => item.sourceRepo) ?? body.repos),
  );
  const rows = selectedRepositoryIdentities(
    body.sourceProvider,
    api,
    [...paths],
    "profileRunId" in body ? body.profileRunId : undefined,
  );
  const approved = listIdentityMappings(target.apiUrl, body.targetOrg, new URL(api).origin).filter(
    (row) => row.status === "approved" && row.targetLogin,
  );
  let complete = rows.length === paths.size;
  const remaining = (kind: "people" | "teams", sourceKind: string) => {
    const decisions = new Set(
      approved.filter((row) => row.sourceKind === sourceKind).map((row) => row.sourceIdentity),
    );
    const missing = new Set<string>();
    for (const row of rows) {
      const observation = row?.[kind];
      if (observation?.kind !== "exact") complete = false;
      if (!observation || observation.kind === "unavailable") continue;
      for (const { sourceIdentity } of observation.records)
        if (!decisions.has(sourceIdentity)) missing.add(sourceIdentity);
    }
    return missing.size;
  };
  const people = remaining("people", "ghe-migrator:gitlab");
  const teams = remaining("teams", "ghe-migrator:gitlab:team");
  const message =
    people || teams
      ? `${people} ${people === 1 ? "person" : "people"} and ${teams} ${teams === 1 ? "team" : "teams"} in this batch need a decision`
      : null;
  return { complete, message };
}
