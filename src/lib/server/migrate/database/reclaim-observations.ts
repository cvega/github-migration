import { z } from "zod";
import { getDb, queryAll } from "$lib/server/core/db";
import type { IdentityMapping } from "./identity-mappings";

const status = z.object({
  text: z.string(),
  tone: z.enum(["success", "danger", "warning"]).optional(),
  ready: z.string().optional(),
});
export type ReclaimStatus = z.infer<typeof status>;

const observation = z.object({
  source_origin: z.string(),
  source_kind: z.string(),
  source_identity: z.string(),
  reclaim_status: z.string().transform((raw) => status.parse(JSON.parse(raw))),
  reclaim_checked_at: z.string(),
});

export function savedReclaimStatuses(api: string, org: string) {
  const rows = queryAll(
    getDb().prepare(
      `SELECT source_origin, source_kind, source_identity, reclaim_status, reclaim_checked_at
     FROM migration_identity_mappings WHERE target_api_url = ? AND target_org = ?
     AND status = 'approved' AND reclaim_status IS NOT NULL`,
    ),
    observation,
    api,
    org,
  );
  return Object.fromEntries(
    rows.map(
      (row) =>
        [
          JSON.stringify([row.source_origin, row.source_kind, row.source_identity]),
          { ...row.reclaim_status, asOf: row.reclaim_checked_at },
        ] as const,
    ),
  );
}

export function saveReclaimObservations(
  observations: Map<IdentityMapping, ReclaimStatus>,
  asOf: string,
) {
  // A slower refresh must not overwrite a newer observation or an edited mapping.
  const db = getDb();
  const update = db.prepare(
    `UPDATE migration_identity_mappings SET reclaim_status = ?, reclaim_checked_at = ?
     WHERE target_api_url = ? AND target_org = ? AND source_origin = ? AND source_kind = ? AND source_identity = ?
     AND target_login = ? AND status = 'approved'
     AND (reclaim_checked_at IS NULL OR reclaim_checked_at <= ?)`,
  );
  db.transaction(() => {
    for (const [mapping, value] of observations)
      update.run(
        JSON.stringify(value),
        asOf,
        mapping.targetApiUrl,
        mapping.targetOrg,
        mapping.sourceOrigin,
        mapping.sourceKind,
        mapping.sourceIdentity,
        mapping.targetLogin,
        asOf,
      );
  })();
}
