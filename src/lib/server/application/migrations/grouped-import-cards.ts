import { z } from "zod";
import {
  type BatchImport,
  type BatchImportRepository,
  IMPORT_STEPS,
} from "$lib/migrate/batch-imports";
import type { Migration } from "$lib/migrate/types";
import { isExecutingMigrationState, isRestartableMigrationState } from "$lib/migration-state";
import {
  canRestartOwnedImport,
  hasConsistentImportState,
  hasOtherBatchOwner,
  ownedContinuationStatus,
  ownsImport,
} from "$lib/server/application/self-service/jobs";
import { getDb, queryAll } from "$lib/server/core/db";
import {
  groupedArchiveFailures,
  groupedImportMembers,
  hasCheckedImportExport,
  hasFreshExportCheckpoint,
  hasGroupedMappingCheckpoint,
} from "$lib/server/migrate/database/grouped-imports";
import { getGhesImportJobByMigrationId } from "$lib/server/migrate/database/import-jobs";
import {
  getMigration,
  hasContradictoryRouteEvidence,
  hasUnresolvedRemoteWork,
} from "$lib/server/migrate/database/migrations";
import { batchRunnerReview } from "$lib/server/migrate/database/runner-acknowledgement";
import type { GhesImportJobPhase } from "$lib/server/migrate/ghes/job";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { archiveReviewBinding } from "./archive-review";

const importHead = z
  .object({
    number: z.number(),
    leader: z.string(),
  })
  .describe("batch import head");

function readHeads(batchId: string) {
  return queryAll(
    getDb().query(`SELECT import_number AS number, migration_id AS leader
    FROM migration_batch_items
    WHERE migration_batch_items.batch_id = ?1 AND import_position = 0
    ORDER BY import_number`),
    importHead,
    batchId,
  );
}

function importStatus(members: Migration[]): BatchImport["status"] {
  if (members.every((m) => m.state === "awaiting_verification")) return "Awaiting verification";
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
  if (member.state === "awaiting_verification") return "Awaiting verification";
  if (member.state === "queued") return "Waiting";
  if (member.state === "succeeded") return "Succeeded";
  if (member.state === "cancelled") return "Cancelled";
  if (member.state === "failed" || member.state === "reconciliation_required") return "Failed";
  return "Running";
}

function importSteps(status: BatchImport["status"], checked: boolean): BatchImport["steps"] {
  const held = status === "Awaiting verification";
  const step = status === "Succeeded" || held ? "Complete" : "Pending";
  return {
    Export: checked ? "Complete" : step,
    Check: checked ? "Failed" : step,
    Upload: step,
    Map: step,
    Import: step,
    Unlock: held ? "Pending" : step,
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
  const { number, leader } = head;
  const job = getGhesImportJobByMigrationId(leader);
  const checks = new Map(groupedArchiveFailures(leader).map((row) => [row.id, row]));
  const status = importStatus(members);
  const stopped = members.every((m) => isRestartableMigrationState(m.state));
  const checked = stopped && hasCheckedImportExport(leader);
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
      ? (job?.failureReason ?? undefined)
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

function scopedMappingReview(leader: string, members: Migration[], local: boolean) {
  const status = ownedContinuationStatus(members);
  const owner = members[0]?.ownerUserId;
  if (local && owner && status === "awaiting_decisions") {
    const archiveBinding = archiveReviewBinding(owner, leader);
    return {
      archiveBinding,
      message: archiveBinding
        ? "Nothing has been uploaded. Review the remaining mappings to continue from the saved export."
        : "An administrator must resolve the remaining mappings. Available once everyone in this import is mapped.",
      continueMember: null,
    };
  }
  return {
    message:
      status === "ready"
        ? "Every person and team has a saved mapping decision. Continue the import."
        : status === "awaiting_decisions"
          ? "Available once everyone in this import is mapped."
          : "This import is paused for identity mapping review.",
    continueMember: status === "ready" ? leader : null,
  };
}

// Build scoped output from approved fields. Provider diagnostics and administrator
// action arguments may name repositories outside the operator's assignments.
function scopedCard(card: BatchImport, leader: string, members: Migration[]): BatchImport {
  const review =
    members.every((m) => m.state === "reconciliation_required") &&
    hasGroupedMappingCheckpoint(leader);
  const phase = getGhesImportJobByMigrationId(leader)?.phase;
  const local = phase === "archive_review";
  const status = review ? "Needs review" : card.status;
  const steps = checkpointSteps(card, phase, status);
  const canCancel = !!card.actions?.canCancel && hasConsistentImportState(members);
  const canRestart = !!card.actions?.canRestart && canRestartOwnedImport(members);
  return {
    actions: canCancel || canRestart ? { member: leader, canCancel, canRestart } : undefined,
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
    mappingReview: review ? scopedMappingReview(leader, members, local) : undefined,
    failureMessage:
      status === "Needs an administrator"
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
  administrator = false,
): BatchImport[] {
  const reviewNumbers = new Set(reviews.map((entry) => entry.number));
  if (owner !== undefined && hasOtherBatchOwner(owner, batchId)) return [];
  const cards = readHeads(batchId)
    .filter(({ number }) => !reviewNumbers.has(number))
    .flatMap((head) => {
      const members = groupedImportMembers(head.leader).map(getMigration);
      const first = members[0];
      if (!first || !members.every((m): m is Migration => m !== null)) return [];
      if (owner !== undefined && !ownsImport(owner, batchId, members)) return [];
      const card = importCard(head, members, first);
      if (owner !== undefined) return scopedCard(card, head.leader, members);
      if (card.status === "Needs an administrator")
        card.runnerReview = batchRunnerReview(batchId, head.leader, administrator);
      return card;
    });
  // A gap in durable import numbers would reveal hidden groups.
  return owner === undefined ? cards : cards.map((card, index) => ({ ...card, number: index + 1 }));
}
