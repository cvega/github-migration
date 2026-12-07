import { z } from "zod";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { VISIBILITIES, type Visibility, visibilityLabel } from "$lib/repository-visibility";
import { getDb, queryOne } from "./db";
import { requireMigrationTargetProfile } from "./targets";

const visibility = z.enum(VISIBILITIES);
const policy = z
  .object({
    allowed: z.array(visibility).min(1).max(3),
    preselected: visibility,
  })
  .refine(
    ({ allowed, preselected }) =>
      allowed.includes(preselected) && new Set(allowed).size === allowed.length,
  );
const stored = z
  .object({
    allowed: z.string().transform((value) => value.split(",")),
    preselected: z.string(),
  })
  .pipe(policy)
  .describe("target visibility policy");
type Target = Pick<MigrationTargetProfile, "id" | "apiUrl">;
export class VisibilityError extends Error {}

export function targetVisibility(target: Target) {
  return (
    queryOne(
      getDb().query(
        "SELECT allowed, preselected FROM target_visibility WHERE target_profile_id=? AND target_api_url=?",
      ),
      stored,
      target.id,
      target.apiUrl,
    ) ?? { allowed: [...VISIBILITIES], preselected: "private" as const }
  );
}

export function saveTargetVisibility(
  target: Target,
  allowed: FormDataEntryValue[],
  selected: FormDataEntryValue | null,
) {
  const result = policy.safeParse({
    allowed,
    preselected: allowed.includes(selected ?? "") ? selected : allowed[0],
  });
  if (!result.success)
    throw new VisibilityError("Choose at least one allowed repository visibility.");
  getDb()
    .query(
      "INSERT OR REPLACE INTO target_visibility (target_profile_id,target_api_url,allowed,preselected) VALUES (?,?,?,?)",
    )
    .run(target.id, target.apiUrl, result.data.allowed.join(","), result.data.preselected);
}

export function admittedVisibility(
  targetProfileId?: string,
  requested?: Visibility,
  saved?: Visibility,
) {
  const target = requireMigrationTargetProfile(targetProfileId);
  const { allowed, preselected } = targetVisibility(target);
  if (requested && !allowed.includes(requested))
    throw new VisibilityError(
      `${visibilityLabel(requested)} isn’t allowed for ${target.displayName}`,
    );
  // An omitted restart choice keeps its saved visibility while policy still permits it.
  return requested ?? (saved && allowed.includes(saved) ? saved : preselected);
}
