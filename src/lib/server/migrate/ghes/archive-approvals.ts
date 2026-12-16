import { z } from "zod";
import { assignedLogin } from "$lib/migrate/request-options";
import type { Migration } from "$lib/migrate/types";
import { getDb, queryOne } from "$lib/server/core/db";
import { getGhesImportJobByMigrationId } from "../database/import-jobs";

type Scope = { membership: string; binding: string; active: Set<string>; repositories: string[] };
let scope: ((migration: Migration) => Scope | undefined) | undefined;
export function setArchiveScope(resolve: NonNullable<typeof scope>) {
  scope = resolve;
}

function digest(...values: unknown[]) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex");
}

// Only the completed manifest traversal can attest to the identities in these bytes.
export function bindArchiveEvidence(
  id: string,
  sha: string,
  membership: string,
  identities: unknown,
) {
  const job = getGhesImportJobByMigrationId(id)!;
  if (job.archiveSha256 !== sha) return;
  getDb().run("UPDATE ghes_import_jobs SET archive_evidence=? WHERE id=?", [
    digest(membership, job.id, job.archivePath, sha, JSON.stringify(identities)),
    job.id,
  ]);
}

const saved = z.object({
  binding: z.string(),
  people: z.array(z.tuple([z.string(), assignedLogin])),
});

export function archiveApprovals(m: Migration) {
  if (!m.ownerUserId) return;
  const row = queryOne(
    getDb().query(`SELECT archive_evidence,archive_approvals,review_identities,
    NOT EXISTS (SELECT 1 FROM json_each(review_identities) WHERE json_extract(value,'$.kind')='team') AS teamFree
    FROM ghes_import_jobs
    WHERE migration_id=? AND archive_evidence IS NOT NULL`),
    z
      .object({
        teamFree: z.number(),
        archive_evidence: z.string(),
        archive_approvals: z.string().nullable(),
        review_identities: z.string().nullable(),
      })
      .describe("archive approvals"),
    m.id,
  );
  if (!row) return;
  const job = getGhesImportJobByMigrationId(m.id)!;
  const current = scope?.(m);
  if (!current || !job.archivePath || !job.archiveSha256) return;
  // Prepared review replaces review_identities with GUID conflicts. The original
  // evidence stays bound to this job, archive and admission through recovery.
  const checkpoint = [current.membership, job.id, job.archivePath, job.archiveSha256];
  const evidence = digest(...checkpoint, row.review_identities);
  if (job.phase === "archive_review" && evidence !== row.archive_evidence) return;
  const binding = digest(...checkpoint, current.binding, row.archive_evidence);
  const decisions = row.archive_approvals && saved.parse(JSON.parse(row.archive_approvals));
  const people = new Map(decisions && decisions.binding === binding ? decisions.people : []);
  for (const key of people.keys()) if (!current.active.has(key)) people.delete(key);
  return { ...current, binding, people, job, teamFree: !!row.teamFree };
}
