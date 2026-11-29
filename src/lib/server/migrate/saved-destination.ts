import type { Migration } from "$lib/migrate/types";
import { DEFAULT_TARGET_PROFILE_ID } from "$lib/migration-target";
import { savedDestinationSchema } from "./schemas";

type SavedRun = Pick<Migration, "targetProfileId" | "targetOrg" | "targetRepo" | "requestOptions">;

const PREFIX = "Saved destination is inconsistent";

function cause(field: string, problem: string): string {
  return `${PREFIX}: ${field} ${problem}`;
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
 * Why a queued or recovered run's saved destination cannot be dispatched, or null.
 * Saved options are parsed with admission's destination schema and must name the
 * admitted target columns. The reason names only the field, never its value.
 */
export function savedDestinationInconsistency(run: SavedRun): string | null {
  if (run.requestOptions === null) return cause("requestOptions", "is missing");
  const options = readOptions(run.requestOptions);
  if (!options) return cause("requestOptions", "is invalid");
  const parsed = savedDestinationSchema.safeParse(options);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? "destination");
    return cause(field, options[field] === undefined ? "is missing" : "is invalid");
  }
  const { targetProfileId = DEFAULT_TARGET_PROFILE_ID, targetOrg, targetRepo } = parsed.data;
  const differs = (field: string) => cause(field, "differs from the admitted destination");
  if (targetProfileId !== run.targetProfileId) return differs("targetProfileId");
  if (targetOrg !== run.targetOrg) return differs("targetOrg");
  if (targetRepo && targetRepo !== run.targetRepo) return differs("targetRepo");
  return null;
}
