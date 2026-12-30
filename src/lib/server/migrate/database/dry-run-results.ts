import { z } from "zod";
import { getDb, queryOne } from "$lib/server/core/db";
import { mappingParts } from "$lib/source/mapping-key";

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

const evidence = z.array(
  z.strictObject({
    repositories: z.array(z.string().min(1)).min(1),
    identities: z.array(
      z.strictObject({
        kind: z.enum(["user", "team"]),
        key: z.string().refine((key) => mappingParts(key) !== null),
      }),
    ),
  }),
);

export type DryRunMappingEvidence = z.output<typeof evidence>;

const row = z.object({
  selection: z.string(),
  route: z.string(),
  observations: z.string(),
  mapping_evidence: z.string().nullable(),
});

function checkedEvidence(input: unknown, rows: z.output<typeof observations>) {
  const groups = evidence.parse(input);
  const paths = new Set(rows.map(({ sourceRepo }) => sourceRepo));
  for (const group of groups)
    for (const path of group.repositories)
      if (!paths.delete(path)) throw new Error("Dry-run evidence selection mismatch");
  return groups;
}

export function savedDryRun(id: string, owner: string | null) {
  const result = queryOne(
    getDb().query(
      "SELECT selection, route, observations, mapping_evidence FROM dry_run_results WHERE id=? AND owner IS ?",
    ),
    row,
    id,
    owner,
  );
  if (!result) throw new Error("Dry run unavailable");
  const repositories = observations.parse(JSON.parse(result.observations));
  return {
    selection: z.record(z.string(), z.unknown()).parse(JSON.parse(result.selection)),
    route: result.route,
    repositories,
    mappingEvidence:
      result.mapping_evidence === null
        ? undefined
        : checkedEvidence(JSON.parse(result.mapping_evidence), repositories),
  };
}

export function saveDryRun(
  owner: string | null,
  selection: Record<string, unknown>,
  route: string,
  repositories: unknown,
  mappingEvidence?: unknown,
) {
  const id = crypto.randomUUID();
  const rows = observations.parse(repositories);
  const keys =
    mappingEvidence === undefined ? null : JSON.stringify(checkedEvidence(mappingEvidence, rows));
  getDb().run(
    "INSERT INTO dry_run_results (id,owner,selection,route,observations,mapping_evidence) VALUES (?,?,?,?,?,?)",
    [id, owner, JSON.stringify(selection), route, JSON.stringify(rows), keys],
  );
  return id;
}
