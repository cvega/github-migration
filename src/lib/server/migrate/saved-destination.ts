import type { Migration } from "$lib/migrate/types";
import { DEFAULT_TARGET_PROFILE_ID } from "$lib/migration-target";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { savedDestinationSchema } from "./schemas";

/**
 * Every stored destination field: its `Migration` key, its `migrations` column, and
 * the admission option that names it, if any. A completeness test derives the same
 * list from the table, the admission schema and the row type independently.
 */
export const DESTINATION_FIELDS = [
  { key: "targetProfileId", column: "target_profile_id", option: "targetProfileId" },
  { key: "targetPlatform", column: "target_platform", option: null },
  { key: "targetApiUrl", column: "target_api_url", option: null },
  { key: "targetOrg", column: "target_org", option: "targetOrg" },
  { key: "targetRepo", column: "target_repo", option: "targetRepo" },
] as const;

type Destination = Pick<Migration, (typeof DESTINATION_FIELDS)[number]["key"]>;

type StoredRun = Destination & Pick<Migration, "sourceRepo" | "requestOptions">;

type Resolution = { destination: Destination; cause: null } | { destination: null; cause: string };

function inconsistent(field: string, problem: string): Resolution {
  return { destination: null, cause: `Saved destination is inconsistent: ${field} ${problem}` };
}

function readOptions(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Resolve a queued or recovered run's destination once, from its admission options
 * and the configured target profile they name, then require every stored destination
 * column to equal it. The cause names only the field, never a value.
 */
export function resolveSavedDestination(run: StoredRun): Resolution {
  if (run.requestOptions === null) return inconsistent("requestOptions", "is missing");
  const options = readOptions(run.requestOptions);
  if (!options) return inconsistent("requestOptions", "is invalid");
  const parsed = savedDestinationSchema.safeParse(options);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? "destination");
    return inconsistent(
      `${field} option`,
      options[field] === undefined ? "is missing" : "is invalid",
    );
  }
  const profile = getMigrationTargetProfile(
    parsed.data.targetProfileId ?? DEFAULT_TARGET_PROFILE_ID,
  );
  if (!profile) return inconsistent("targetProfileId option", "names no configured destination");
  const destination: Destination = {
    targetProfileId: profile.id,
    targetPlatform: profile.platform,
    targetApiUrl: profile.apiUrl,
    targetOrg: parsed.data.targetOrg,
    targetRepo: parsed.data.targetRepo || run.sourceRepo,
  };
  for (const field of DESTINATION_FIELDS) {
    if (run[field.key] !== destination[field.key])
      return inconsistent(`${field.column} column`, "differs from the admitted destination");
  }
  return { destination, cause: null };
}

export class SavedDestinationError extends Error {}

/** The run with its destination replaced by the resolved one; throws when inconsistent. */
export function withResolvedDestination<T extends StoredRun>(run: T): T {
  const resolution = resolveSavedDestination(run);
  if (resolution.cause !== null) throw new SavedDestinationError(resolution.cause);
  return { ...run, ...resolution.destination };
}
