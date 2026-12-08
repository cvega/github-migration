import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { insertEvent } from "../database/events";
import { groupedImportMembers } from "../database/grouped-imports";
import {
  getGhesImportJobByMigrationId,
  updateGhesImportJobCheckpoint,
} from "../database/import-jobs";
import {
  getMigration,
  hasContradictoryRouteEvidence,
  hasSavedRemoteWork,
  updateMigrationState,
} from "../database/migrations";
import type { ExporterSourceProvider } from "../exporters/worker";
import { activeMigrationRuns, type RunRegistration } from "../runs/active";
import { broadcastMigrationEvent } from "../runs/events";
import { checkGroupedArchive } from "./grouped-archive";
import type { GhesImportJob } from "./job";

export type Claims = readonly ({ id: string } & RunRegistration)[];

export function claimedGroupMembers(claims: Claims, provider: ExporterSourceProvider) {
  const ids = groupedImportMembers(claims[0]?.id ?? "");
  if (!ids.length || ids.length !== claims.length)
    throw new Error("Shared import claim is missing");
  return ids.map((id, index) => {
    const claim = claims[index]!;
    const member = getMigration(id);
    if (
      claim.id !== id ||
      !activeMigrationRuns.owns(id, claim.token) ||
      member?.sourceProvider !== provider ||
      !["pending", "running"].includes(member.state)
    )
      throw new Error("Shared import claim changed");
    return member;
  });
}

export function groupedRepositories(members: Migration[]) {
  return members.map((member) => ({
    path: `${member.sourceOrg}/${member.sourceRepo}`,
    visibility:
      tryParsePersistedRequestOptions(member.requestOptions)?.targetRepoVisibility ??
      ("private" as const),
  }));
}

function requireLocalCheckpoint(leader: string, job: GhesImportJob, members: Migration[]) {
  const current = getGhesImportJobByMigrationId(leader);
  if (
    current?.id !== job.id ||
    current.phase !== "archive_ready" ||
    current.ghesImportId !== null ||
    current.archivePath !== job.archivePath ||
    current.archiveSha256 !== job.archiveSha256 ||
    members.some(
      (m) => hasContradictoryRouteEvidence(m.id) || (m.id !== leader && hasSavedRemoteWork(m.id)),
    ) ||
    !getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND
        (pipeline_step IS NULL OR pipeline_step IN ('preflight','source_export','source_export_ready'))`)
      .get(leader)
  )
    throw new Error("Shared import checkpoint changed before upload");
}

function unreadableArchive(signal: AbortSignal) {
  signal.throwIfAborted();
  return {
    message: "The shared export could not be read. Nothing was uploaded. Restart the import.",
    problems: new Map<string, string>(),
    missing: [] as string[],
  };
}

// Separate from the prepared-GUID mapping check: only the leader's local archive
// may establish that nothing was uploaded. Recheck claims and checkpoints after I/O.
export async function checkGroupedExportBeforeUpload(
  claims: Claims,
  sourceProvider: ExporterSourceProvider,
  sourceWebUrl: string,
  targetWebUrl: string,
) {
  const members = claimedGroupMembers(claims, sourceProvider);
  const leader = members[0]!.id;
  const job = getGhesImportJobByMigrationId(leader);
  if (job?.phase !== "archive_ready" || !job.archivePath || job.ghesImportId !== null)
    throw new Error("Shared import requires a local archive before upload");
  const signal = AbortSignal.any(claims.map((claim) => claim.signal));
  const result = await checkGroupedArchive(
    job.archivePath,
    { sourceProvider, sourceWebUrl, targetWebUrl, repositories: groupedRepositories(members) },
    signal,
  ).catch(() => unreadableArchive(signal));
  const events: MigrationEvent[] = [];
  getDb()
    .transaction(() => {
      signal.throwIfAborted();
      claimedGroupMembers(claims, sourceProvider);
      requireLocalCheckpoint(leader, job, members);
      if (!result.message) return;
      updateGhesImportJobCheckpoint(job.id, "failed", { failureReason: result.message });
      const completedAt = new Date().toISOString();
      for (const m of members) {
        const path = `${m.sourceOrg}/${m.sourceRepo}`;
        const problem = result.problems.get(path) ?? null;
        getDb()
          .query(
            "UPDATE migration_batch_items SET archive_missing = ?, archive_problem = ? WHERE migration_id = ?",
          )
          .run(Number(result.missing.includes(path)), problem, m.id);
        const event: MigrationEvent = {
          migrationId: m.id,
          eventType: "failure",
          phase: "FAILED",
          payload: { error: problem ?? result.message },
          createdAt: completedAt,
        };
        event.id = insertEvent(event);
        events.push(event);
        updateMigrationState(m.id, "failed", {
          failureReason: problem ?? result.message,
          completedAt,
        });
      }
    })
    .immediate();
  for (const event of events) broadcastMigrationEvent(event.migrationId, event);
  return result;
}
