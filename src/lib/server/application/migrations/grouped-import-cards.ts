import { z } from "zod";
import {
  type BatchImport,
  type BatchImportRepository,
  IMPORT_STEPS,
} from "$lib/migrate/batch-imports";
import type { Migration } from "$lib/migrate/types";
import { isExecutingMigrationState, isRestartableMigrationState } from "$lib/migration-state";
import { ownedExecutionGrant } from "$lib/server/application/self-service/jobs";
import { getDb, queryAll } from "$lib/server/core/db";
import {
  groupedArchiveFailures,
  groupedImportMembers,
  hasAdmittedImportMembership,
  hasFreshExportCheckpoint,
  hasGroupedMappingCheckpoint,
} from "$lib/server/migrate/database/grouped-imports";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import {
  getMigration,
  hasContradictoryRouteEvidence,
  hasUnresolvedRemoteWork,
  requiresManualImportReview,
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

function readHeads(batchId: string, owner?: string) {
  return queryAll(
    getDb().query(`SELECT import_number AS number, migration_id AS leader,
    (m.github_migration_id IS NULL AND m.source_export_id IS NULL AND
     (m.pipeline_step IS NULL OR m.pipeline_step IN ('preflight','source_export','source_export_ready'))) AS beforeUpload
    FROM migration_batch_items JOIN migrations m ON m.id = migration_id
    WHERE migration_batch_items.batch_id = ?1 AND import_position = 0
      AND (?2 IS NULL OR NOT EXISTS (
        SELECT 1 FROM migrations WHERE batch_id = ?1 AND owner_user_id IS NOT ?2
      )) ORDER BY import_number`),
    importHead,
    batchId,
    owner ?? null,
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

function importSteps(status: BatchImport["status"], checked: boolean): BatchImport["steps"] {
  const step = status === "Succeeded" ? "Complete" : "Pending";
  return {
    Export: checked ? "Complete" : step,
    Check: checked ? "Failed" : step,
    Upload: step,
    Map: step,
    Import: step,
    Unlock: step,
  };
}

function administratorMessage(job: ReturnType<typeof getGhesImportJobByMigrationId>) {
  if (job?.phase === "restoring_grants" && job.failureReason) return job.failureReason;
  if (job?.requiresIdentityAudit && job.phase === "auditing" && job.failureReason)
    return job.failureReason;
  return "Check the import on GHES before continuing. Its outcome requires manual verification.";
}

// A failed state alone doesn't say whether GHES received an import.
function restartSafe(id: string, checked: boolean) {
  return (
    !hasContradictoryRouteEvidence(id) &&
    (checked || !hasUnresolvedRemoteWork(id) || hasFreshExportCheckpoint(id))
  );
}

function importCard(
  head: z.infer<typeof importHead>,
  members: Migration[],
  first: Migration,
): BatchImport {
  const { number, leader, beforeUpload } = head;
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
  return {
    number,
    status: unknown ? "Needs an administrator" : status,
    steps: importSteps(status, checked),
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
        ? administratorMessage(job)
        : (first.failureReason ?? undefined),
    actions: { member: leader, canCancel, canRestart },
  };
}

const activeSteps: Partial<Record<GhesImportJobPhase, keyof BatchImport["steps"]>> = {
  exporting: "Export",
  archive_ready: "Check",
  archive_review: "Check",
  transferring: "Upload",
  preparing: "Map",
  mapping: "Map",
  mapping_review: "Map",
  importing: "Import",
  auditing: "Unlock",
  unlocking: "Unlock",
  restoring_grants: "Unlock",
} as const;

function checkpointSteps(
  card: BatchImport,
  phase: GhesImportJobPhase | undefined,
  status: BatchImport["status"],
) {
  const steps = { ...card.steps };
  const active = phase && activeSteps[phase];
  if (!active || !["Running", "Needs review", "Needs an administrator"].includes(status))
    return steps;
  for (const step of IMPORT_STEPS) {
    if (step === active) {
      steps[step] = status === "Running" ? "Running" : "Needs review";
      break;
    }
    steps[step] = "Complete";
  }
  return steps;
}

// Build scoped output from approved fields. Provider diagnostics and administrator
// action arguments may name repositories outside the operator's assignments.
function scopedCard(card: BatchImport, leader: string, members: Migration[]): BatchImport {
  const review =
    members.every((m) => m.state === "reconciliation_required") &&
    hasGroupedMappingCheckpoint(leader);
  const phase = getGhesImportJobByMigrationId(leader)?.phase;
  const local = phase === "archive_review";
  // Failed or cancelled before the import started can keep a job for cleanup.
  // A retained job alone does not mean the appliance outcome is unknown.
  const state = importStatus(members);
  const status = review
    ? "Needs review"
    : state === "Needs review" ||
        (card.status === "Needs an administrator" &&
          members.some(
            (m) => requiresManualImportReview(m.id) || hasContradictoryRouteEvidence(m.id),
          ))
      ? "Needs an administrator"
      : state;
  const steps = checkpointSteps(card, phase, status);
  return {
    number: card.number,
    status,
    steps,
    projects: card.projects,
    targetOrganization: card.targetOrganization,
    host: "",
    sizeKb: card.sizeKb,
    repositories: card.repositories.map(({ migrationId, source, target, sizeKb, status }) => ({
      migrationId,
      source,
      target,
      sizeKb,
      status: review ? (local ? "In export" : "Uploaded") : status,
    })),
    failureMessage: review
      ? "This import is paused for identity mapping review."
      : status === "Needs an administrator"
        ? "An administrator needs to verify the import outcome on GitHub Enterprise Server. No action is required from you."
        : steps.Check === "Failed"
          ? "The export check failed before upload."
          : undefined,
  };
}

export function groupedImportCards(
  batchId: string,
  reviews: BatchImport[],
  owner?: string,
): BatchImport[] {
  const reviewNumbers = new Set(reviews.map((entry) => entry.number));
  const cards = readHeads(batchId, owner)
    .filter(({ number }) => !reviewNumbers.has(number))
    .flatMap((head) => {
      const members = groupedImportMembers(head.leader).map(getMigration);
      const first = members[0];
      if (!first || !members.every((m): m is Migration => m !== null)) return [];
      if (
        owner !== undefined &&
        (!members.every(
          (m) => m.batchId === batchId && ownedExecutionGrant(owner, m)?.canMigrate,
        ) ||
          !hasAdmittedImportMembership(members))
      )
        return [];
      const card = importCard(head, members, first);
      return owner === undefined ? card : scopedCard(card, head.leader, members);
    });
  // A gap in durable import numbers would reveal hidden groups.
  return owner === undefined ? cards : cards.map((card, index) => ({ ...card, number: index + 1 }));
}
