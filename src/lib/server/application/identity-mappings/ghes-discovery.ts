import { fail } from "@sveltejs/kit";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { discoverIdentityMapping } from "$lib/server/migrate/database/identity-mappings";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { getGhesIdentityConflicts } from "$lib/server/migrate/ghes/mapping";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";
import { isSafeGhesSourceIdentity } from "$lib/server/migrate/identity-input";

/** Records each conflicting user and team as pending; teams use the team identity kind. */
function recordConflicts(
  targetApiUrl: string,
  organization: string,
  sourceProvider: string,
  conflicts: string,
): { users: number; teams: number } {
  // Only safe projections of reported URLs are recorded, as the importer does.
  const sourceKind = `ghe-migrator:${sourceProvider}`;
  const users = [...new Set(getGhesIdentityConflicts(conflicts, "user"))].filter((identity) =>
    isSafeGhesSourceIdentity(sourceKind, identity),
  );
  const teams = [...new Set(getGhesIdentityConflicts(conflicts, "team"))].filter((identity) =>
    isSafeGhesSourceIdentity(`${sourceKind}:team`, identity),
  );
  for (const identity of users)
    discoverIdentityMapping(targetApiUrl, organization, sourceKind, identity);
  for (const identity of teams)
    discoverIdentityMapping(targetApiUrl, organization, `${sourceKind}:team`, identity);
  return { users: users.length, teams: teams.length };
}

export async function discoverConflicts(formData: FormData) {
  const targetId = String(formData.get("target") ?? "").trim();
  const organization = String(formData.get("organization") ?? "").trim();
  const migrationId = String(formData.get("migrationId") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const migration = getMigration(migrationId);
  const job = migration ? getGhesImportJobByMigrationId(migration.id) : null;
  if (
    target?.platform !== "ghes" ||
    !target.organizations.includes(organization) ||
    !migration ||
    migration.state !== "failed" ||
    migration.targetApiUrl !== target.apiUrl ||
    migration.targetOrg.toLowerCase() !== organization.toLowerCase() ||
    !job?.ghesImportId
  ) {
    return fail(400, { error: "Choose a failed GHES migration for the selected target." });
  }
  let ssh: GhesSshClient | null = null;
  try {
    const config = getGhesTargetConnectionConfig(migration.targetProfileId);
    if (config.profile.apiUrl !== target.apiUrl) {
      return fail(409, { error: "The GHES target changed since this migration was submitted." });
    }
    ssh = new GhesSshClient(config);
    await ssh.connect();
    const conflicts = (await ssh.conflicts(job.ghesImportId)).stdout;
    const found = recordConflicts(target.apiUrl, organization, migration.sourceProvider, conflicts);
    return {
      success: `Found ${found.users} GHES user and ${found.teams} team conflict(s).`,
    };
  } catch (error) {
    const reason = safeErrorReason(error, "Could not load GHES user conflicts");
    console.error("[mannequins]", reason);
    return fail(502, {
      error: reason,
    });
  } finally {
    ssh?.disconnect();
  }
}
