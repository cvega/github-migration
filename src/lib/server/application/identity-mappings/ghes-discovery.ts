import { fail } from "@sveltejs/kit";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { discoverIdentityMapping } from "$lib/server/migrate/database/identity-mappings";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { getGhesUserConflicts } from "$lib/server/migrate/ghes/mapping";
import { GhesSshClient } from "$lib/server/migrate/ghes/ssh";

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
    const identities = getGhesUserConflicts((await ssh.conflicts(job.ghesImportId)).stdout);
    for (const identity of identities) {
      discoverIdentityMapping(
        target.apiUrl,
        organization,
        `ghe-migrator:${migration.sourceProvider}`,
        identity,
      );
    }
    return { success: `Found ${identities.length} GHES user conflict(s).` };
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
