import { z } from "zod";
import {
  type BatchImport,
  type BatchImportRepository,
  IMPORT_STEPS,
} from "$lib/migrate/batch-imports";
import type { Migration } from "$lib/migrate/types";
import { isExecutingMigrationState, isRestartableMigrationState } from "$lib/migration-state";
import { getDb, queryAll } from "$lib/server/core/db";
import {
  groupedArchiveFailures,
  groupedImportMembers,
  hasFreshExportCheckpoint,
} from "$lib/server/migrate/database/grouped-imports";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import {
  getMigration,
  hasContradictoryRouteEvidence,
  hasUnresolvedRemoteWork,
} from "$lib/server/migrate/database/migrations";
import type { GhesImportJobPhase } from "$lib/server/migrate/ghes/job";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";

const importHead = z
  .object({
    number: z.number(),
    leader: z.string(),
    beforeUpload: z.union([z.literal(0), z.literal(1)]).transform(Boolean),
  })
  .describe("batch import head");

function readHeads(batchId: string) {
  return queryAll(
    getDb().query(`SELECT import_number AS number, migration_id AS leader,
    (m.github_migration_id IS NULL AND m.source_export_id IS NULL AND
     (m.pipeline_step IS NULL OR m.pipeline_step IN ('preflight','source_export','source_export_ready'))) AS beforeUpload
    FROM migration_batch_items JOIN migrations m ON m.id = migration_id
    WHERE migration_batch_items.batch_id = ? AND import_position = 0 ORDER BY import_number`),
    importHead,
    batchId,
  );
}

function importStatus(members: Migration[]): BatchImport["status"] {
  if (members.every((m) => m.state === "succeeded")) return "Succeeded";
  if (members.some((m) => m.state === "reconciliation_required")) return "Needs review";
  if (members.some((m) => isExecutingMigrationState(m.state) || m.state === "cancelling"))
    return "Running";
  if (members.every((m) => m.state === "queued")) return "Waiting";
  if (members.every((m) => m.state === "cancelled")) return "Cancelled";
  return "Failed";
}

function repositoryStatus(
  member: Migration,
  check: { missing: boolean; problem: string | null } | undefined,
): BatchImportRepository["status"] {
  if (check?.missing) return "Missing from export";
  if (check) return check.problem ? "Failed" : "In export";
  if (member.state === "queued") return "Waiting";
  if (member.state === "succeeded") return "Succeeded";
  if (member.state === "cancelled") return "Cancelled";
  if (member.state === "failed" || member.state === "reconciliation_required") return "Failed";
  return "Running";
}

function importSteps(
  status: BatchImport["status"],
  phase: GhesImportJobPhase | undefined,
  checked: boolean,
): BatchImport["steps"] {
  const running: Partial<Record<GhesImportJobPhase, (typeof IMPORT_STEPS)[number]>> = {
    exporting: "Export",
    archive_ready: "Check",
    transferring: "Upload",
    preparing: "Upload",
    mapping: "Map",
    importing: "Import",
    auditing: "Import",
    unlocking: "Unlock",
  };
  const current = checked ? "Check" : status === "Running" && phase ? running[phase] : undefined;
  const position = current ? IMPORT_STEPS.indexOf(current) : -1;
  const state = (step: (typeof IMPORT_STEPS)[number]): BatchImport["steps"]["Export"] => {
    if (status === "Succeeded" || IMPORT_STEPS.indexOf(step) < position) return "Complete";
    if (step === current) return checked ? "Failed" : "Running";
    return "Pending";
  };
  return {
    Export: state("Export"),
    Check: state("Check"),
    Upload: state("Upload"),
    Map: state("Map"),
    Import: state("Import"),
    Unlock: state("Unlock"),
  };
}

// A failed state alone doesn't say whether GHES received an import.
function restartSafe(id: string, checked: boolean) {
  return (
    !hasContradictoryRouteEvidence(id) &&
    (checked || !hasUnresolvedRemoteWork(id) || hasFreshExportCheckpoint(id))
  );
}

function importCard(head: z.infer<typeof importHead>): BatchImport[] {
  const { number, leader, beforeUpload } = head;
  const members = groupedImportMembers(leader).map(getMigration);
  const first = members[0];
  if (!first || !members.every((m): m is Migration => m !== null)) return [];
  const job = getGhesImportJobByMigrationId(leader);
  const checks = new Map(groupedArchiveFailures(leader).map((row) => [row.id, row]));
  const status = importStatus(members);
  const stopped = members.every((m) => isRestartableMigrationState(m.state));
  const checked =
    stopped &&
    beforeUpload &&
    job?.phase === "failed" &&
    job.ghesImportId === null &&
    job.archivePath !== null &&
    members.every((m) => checks.has(m.id));
  const safe = (id: string) => restartSafe(id, id === leader && checked);
  const canRestart =
    stopped && members.every((m) => !activeMigrationRuns.hasClaim(m.id) && safe(m.id));
  const canCancel = members.every((m) =>
    activeMigrationRuns.hasClaim(m.id)
      ? isExecutingMigrationState(m.state)
      : m.state === "queued" && safe(m.id),
  );
  const unknown = status === "Needs review" || (stopped && members.some((m) => !safe(m.id)));
  return [
    {
      number,
      status: unknown ? "Needs an administrator" : status,
      steps: importSteps(status, job?.phase, checked),
      projects: [...new Set(members.map((m) => m.sourceOrg))],
      host: new URL(first.targetApiUrl).host,
      targetOrganization: first.targetOrg,
      sizeKb: members.reduce<number | null>(
        (sum, m) => (sum === null || m.sourceSizeKb === null ? null : sum + m.sourceSizeKb),
        0,
      ),
      repositories: members.map((m) => ({
        migrationId: m.id,
        source: `${m.sourceOrg}/${m.sourceRepo}`,
        target: `${m.targetOrg}/${m.targetRepo}`,
        sizeKb: m.sourceSizeKb,
        status: repositoryStatus(m, checked ? checks.get(m.id) : undefined),
        failureMessage: checked ? (checks.get(m.id)?.problem ?? undefined) : undefined,
      })),
      failureMessage: checked
        ? (job.failureReason ?? undefined)
        : unknown
          ? "Check the import on GHES before continuing. Its outcome requires manual verification."
          : (first.failureReason ?? undefined),
      actions: { member: leader, canCancel, canRestart },
    },
  ];
}

export function groupedImportCards(batchId: string, reviews: BatchImport[]): BatchImport[] {
  const reviewNumbers = new Set(reviews.map((entry) => entry.number));
  return readHeads(batchId)
    .filter(({ number }) => !reviewNumbers.has(number))
    .flatMap(importCard);
}
