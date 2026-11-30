import { fail } from "@sveltejs/kit";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { discoverIdentityMapping } from "$lib/server/migrate/database/identity-mappings";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import { getMigration } from "$lib/server/migrate/database/migrations";
import {
  checkGhesRows,
  getGhesIdentityConflicts,
  getGhesRejectedIdentities,
  MalformedGhesRow,
} from "$lib/server/migrate/ghes/mapping";
import { GhesOutputEncodingError, GhesSshClient } from "$lib/server/migrate/ghes/ssh";

/** At most this many rejected URLs are named, by safe display only, in the result. */
const MAX_NAMED_REJECTIONS = 5;

/**
 * Records each conflicting user and team as pending by its exact reported URL,
 * as the importer does; teams use the team identity kind. A reported URL that
 * is rejected as a key is not recorded and is named only by its safe display.
 */
function recordConflicts(
  targetApiUrl: string,
  organization: string,
  sourceProvider: string,
  conflicts: string,
): { users: number; teams: number; rejected: string[] } {
  // A row that could be used only by trimming or cleaning it is refused before anything is recorded.
  checkGhesRows(conflicts, "conflicts", `ghe-migrator:${sourceProvider}`);
  const counts = { users: 0, teams: 0 };
  const rejected: string[] = [];
  for (const [model, kind] of [
    ["user", `ghe-migrator:${sourceProvider}`],
    ["team", `ghe-migrator:${sourceProvider}:team`],
  ] as const) {
    const keys = [...new Set(getGhesIdentityConflicts(conflicts, model))];
    for (const key of keys) discoverIdentityMapping(targetApiUrl, organization, kind, key);
    counts[model === "user" ? "users" : "teams"] = keys.length;
    rejected.push(...getGhesRejectedIdentities(conflicts, model, kind));
  }
  return { ...counts, rejected: [...new Set(rejected)] };
}

function discoveryResult(found: ReturnType<typeof recordConflicts>): string {
  const summary = `Found ${found.users} GHES user and ${found.teams} team conflict(s).`;
  if (found.rejected.length === 0) return summary;
  const named = found.rejected.slice(0, MAX_NAMED_REJECTIONS).join("; ");
  const more = found.rejected.length - MAX_NAMED_REJECTIONS;
  return `${summary} ${found.rejected.length} reported URL(s) could not be recorded: ${named}${more > 0 ? `; and ${more} more` : ""}.`;
}

/** The 502 result for a failed discovery, naming only causes our code wrote. */
function discoveryFailure(error: unknown) {
  // The malformed-row message names the row by line, type and safe display
  // only; the encoding message names the command only, never its bytes.
  if (error instanceof MalformedGhesRow || error instanceof GhesOutputEncodingError)
    return fail(502, { error: `Nothing was recorded. ${error.message}` });
  const reason = safeErrorReason(error, "Could not load GHES user conflicts");
  console.error("[mannequins]", reason);
  return fail(502, { error: reason });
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
    return { success: discoveryResult(found) };
  } catch (error) {
    return discoveryFailure(error);
  } finally {
    ssh?.disconnect();
  }
}
