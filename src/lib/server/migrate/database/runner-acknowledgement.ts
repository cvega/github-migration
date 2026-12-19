import { z } from "zod";
import type { AuthUser } from "$lib/auth-user";
import type { Migration } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { supportsGroupedImports } from "$lib/source-provider";
import { binding } from "../../../../../scripts/ghes-runner/contract";
import { activeMigrationRuns } from "../runs/active";
import { BATCH_RUNNER_RECEIPT_SQL, BATCH_RUNNER_RELEASE_SQL } from "./columns";
import { groupedImportMembers, hasAdmittedImportMembership } from "./grouped-imports";
import { getMigration, hasContradictoryRouteEvidence } from "./migrations";

const text = z.string().min(1);
const receiptRow = z.object({
  id: text,
  receipt: text,
  released_at: z.iso.datetime(),
  runner_binding: text,
  runner_group: text.nullable(),
  runner_ack_receipt: text.nullable(),
  runner_ack_actor: text.nullable(),
  runner_ack_username: text.nullable(),
  runner_ack_at: z.iso.datetime().nullable(),
});

function readRelease(batchId: string, leader: string) {
  const first = getMigration(leader);
  if (
    first?.batchId !== batchId ||
    !supportsGroupedImports(first.sourceProvider, first.targetPlatform, first.sourceApiUrl)
  )
    return null;
  const raw = getDb()
    .query(`SELECT job.id, ${BATCH_RUNNER_RECEIPT_SQL} AS receipt, released_at,
    runner_binding, runner_group, runner_ack_receipt, runner_ack_actor, runner_ack_username, runner_ack_at
    FROM ghes_import_jobs job JOIN migrations ON migrations.id = job.migration_id
    WHERE migrations.id = ? AND json_valid(job.runner_binding) AND ${BATCH_RUNNER_RELEASE_SQL}`)
    .get(leader);
  const parsed = receiptRow.safeParse(raw);
  if (!parsed.success || !binding.safeParse(JSON.parse(parsed.data.runner_binding)).success)
    return null;
  const members = parsed.data.runner_group
    ? groupedImportMembers(leader).map(getMigration)
    : [first];
  if (
    !members.every(
      (m): m is Migration =>
        m !== null && !activeMigrationRuns.hasClaim(m.id) && !hasContradictoryRouteEvidence(m.id),
    ) ||
    (parsed.data.runner_group !== null && !hasAdmittedImportMembership(members))
  )
    return null;
  const row = parsed.data;
  return { ...row, token: new Bun.CryptoHasher("sha256").update(row.receipt).digest("hex") };
}

export function batchRunnerReview(batchId: string, leader: string, authorized: boolean) {
  const row = readRelease(batchId, leader);
  if (!row) return undefined;
  if (row.runner_ack_receipt === row.receipt && row.runner_ack_username && row.runner_ack_at) {
    return {
      acknowledged: true as const,
      ...(authorized && {
        actor: row.runner_ack_username,
        at: row.runner_ack_at,
      }),
    };
  }
  if (authorized && row.runner_ack_receipt === null)
    return { acknowledged: false as const, token: row.token, leader };
}

export function acknowledgeBatchRunnerRelease(
  batchId: string,
  leader: string,
  token: string,
  actor: AuthUser,
) {
  const db = getDb();
  return db
    .transaction(() => {
      const row = readRelease(batchId, leader);
      if (row?.token !== token) return false;
      if (row.runner_ack_receipt !== null) return row.runner_ack_receipt === row.receipt;
      return (
        db
          .query(`UPDATE ghes_import_jobs SET runner_ack_receipt = ?, runner_ack_actor = ?,
      runner_ack_username = ?, runner_ack_at = ? WHERE id = ? AND runner_ack_receipt IS NULL`)
          .run(row.receipt, actor.id, actor.username, new Date().toISOString(), row.id).changes ===
        1
      );
    })
    .immediate();
}
