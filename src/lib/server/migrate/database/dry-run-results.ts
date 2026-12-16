import { z } from "zod";
import { getDb, queryOne } from "$lib/server/core/db";

const count = z.object({
  coverage: z.enum(["exact", "at-least", "unavailable"]),
  missing: z.number().int().nonnegative().nullable(),
});
const observations = z
  .array(
    z.object({
      sourceRepo: z.string(),
      targetRepo: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
      source: z.enum(["readable", "unreadable", "unavailable"]),
      targetName: z.enum(["available", "taken", "unavailable"]),
      visibility: z.enum(["allowed", "disallowed", "unavailable"]),
      people: count.extend({ lookupUnavailable: z.boolean() }),
      teams: count,
      shareAccess: z.enum(["limited", "unavailable", "unsupported"]).optional(),
      status: z.enum(["blocked", "unavailable", "ready"]),
    }),
  )
  .min(1);

const row = z.object({ selection: z.string(), route: z.string(), observations: z.string() });

export function savedDryRun(id: string, owner: string | null) {
  const result = queryOne(
    getDb().query(
      "SELECT selection, route, observations FROM dry_run_results WHERE id=? AND owner IS ?",
    ),
    row,
    id,
    owner,
  );
  if (!result) throw new Error("Dry run unavailable");
  return {
    selection: z.record(z.string(), z.unknown()).parse(JSON.parse(result.selection)),
    route: result.route,
    repositories: observations.parse(JSON.parse(result.observations)),
  };
}

export function saveDryRun(
  owner: string | null,
  selection: Record<string, unknown>,
  route: string,
  repositories: unknown,
) {
  const id = crypto.randomUUID();
  getDb().run(
    "INSERT INTO dry_run_results (id,owner,selection,route,observations) VALUES (?,?,?,?,?)",
    [id, owner, JSON.stringify(selection), route, JSON.stringify(observations.parse(repositories))],
  );
  return id;
}
