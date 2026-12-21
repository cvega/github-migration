import { z } from "zod";
import type { CreateMigrationRequest, Migration, MigrationEvent } from "$lib/migrate/types";
import { getDb, queryOne } from "$lib/server/core/db";
import { targetListError } from "$lib/server/core/target-list";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { hasStepSinceRestart, insertEvent, insertQueuedGhesWaitSteps } from "../database/events";
import {
  groupedImportMembers,
  hasAdmittedImportMembership,
  hasGroupedMappingCheckpoint,
  isGroupedImportMember,
  localReviewDecisions,
  ownedImportDigest,
} from "../database/grouped-imports";
import {
  getMigration,
  getNextQueuedMigration,
  hasContradictoryRouteEvidence,
  hasSavedRemoteWork,
  hasUnreconciledGhesImport,
  isBatchAdmissionBlocked,
  isGhesSlotHeld,
  persistedGhesBlocker,
  undispatchedState,
  updateMigrationState,
} from "../database/migrations";
import { getActiveMigrationCount } from "../database/stats";
import { nextVerification, verificationMemberIds } from "../database/verification-hold";
import {
  activeMigrationRuns,
  type Claims,
  type PrepareRetryPolicy,
  type RunRegistration,
} from "./active";
import { guardDispatch } from "./dispatch-guard";
import { broadcastMigrationEvent, closeMigrationEventStream, insertLifecycleStep } from "./events";

export const MAX_CONCURRENT_MIGRATIONS = 10;

export type PipelineLauncher = (id: string, request: CreateMigrationRequest) => boolean;

// A terminal row can still own the appliance until its executor settles.
const SETTLING_GHES = `SELECT id FROM migrations
    WHERE id IN (SELECT value FROM json_each(?)) AND (target_platform != 'ghec' OR EXISTS (
      SELECT 1 FROM ghes_import_jobs WHERE migration_id = migrations.id)) LIMIT 1`;

function ghesBusy(): boolean {
  if (isGhesSlotHeld()) return true;
  const ids = [...activeMigrationRuns.activeIds()];
  return ids.length > 0 && !!getDb().query(SETTLING_GHES).get(JSON.stringify(ids));
}

export function ghesQueueBlocker() {
  const blocker = persistedGhesBlocker();
  if (blocker) return blocker;
  const ids = [...activeMigrationRuns.activeIds()];
  if (!ids.length) return null;
  const settling = queryOne(
    getDb().query(SETTLING_GHES),
    z.object({ id: z.string() }),
    JSON.stringify(ids),
  );
  return settling && { id: settling.id, reason: "active" as const };
}

export function shouldQueueMigration(migration: Migration): boolean {
  return (
    getCapacityUsage() >= MAX_CONCURRENT_MIGRATIONS ||
    (migration.targetPlatform === "ghes" && ghesBusy()) ||
    isBatchAdmissionBlocked(migration)
  );
}

const WAITING_FOR_REVIEW = "GHES migration queued pending administrator review.";

export function recordGhesQueueHold(migration: Migration): void {
  if (migration.targetPlatform === "ghes" && hasUnreconciledGhesImport())
    insertLifecycleStep(migration.id, WAITING_FOR_REVIEW);
}

export function recordExistingGhesQueueHold(blockerId?: string): void {
  if (hasUnreconciledGhesImport(blockerId)) insertQueuedGhesWaitSteps(WAITING_FOR_REVIEW);
}

export function getCapacityUsage(): number {
  return getActiveMigrationCount([...activeMigrationRuns.activeIds()]);
}

// Fresh attempts only. The executor runs asynchronously after registration.
export function launchClaimedMigration(
  id: string,
  request: CreateMigrationRequest,
  launchPipeline: PipelineLauncher,
): boolean {
  try {
    if (launchPipeline(id, request)) return true;
  } catch {
    // Launcher errors may contain request data.
  }
  console.error(`[manager] Could not launch claimed migration ${id}`);
  // A refused registration can mean an existing run still owns the row.
  if (!activeMigrationRuns.isActive(id)) {
    const state = undispatchedState(id);
    const failureReason = "Migration could not be launched";
    const event: MigrationEvent = {
      migrationId: id,
      eventType: "failure",
      phase: "FAILED",
      payload: { error: failureReason },
      createdAt: new Date().toISOString(),
    };
    const recorded = getDb().transaction(() => {
      if (!updateMigrationState(id, state, { failureReason, completedAt: event.createdAt }))
        return false;
      event.id = insertEvent(event);
      return true;
    })();
    if (recorded) {
      broadcastMigrationEvent(id, event);
      closeMigrationEventStream(id, state);
    }
  }
  return false;
}

export function drainMigrationQueue(launchPipeline: PipelineLauncher): void {
  while (true) {
    const claimed = getDb().transaction(() => {
      if (getCapacityUsage() >= MAX_CONCURRENT_MIGRATIONS) return null;
      const candidate = getNextQueuedMigration(ghesBusy());
      if (candidate?.migration) updateMigrationState(candidate.id, "pending");
      return candidate;
    })();

    if (!claimed) break;
    if (!claimed.migration) {
      activeMigrationRuns.dropQueued(claimed.id);
      continue;
    }
    const request = activeMigrationRuns.takeQueued(claimed.id);
    let guarded: ReturnType<typeof guardDispatch> | undefined;
    try {
      guarded = guardDispatch(claimed.migration, "queue");
    } catch {
      // An unavailable route is reported by the launcher below.
    }
    if (guarded && guarded.refusal !== null) {
      // Only the outcome is recorded; saved options and checkpoints stay for review.
      updateMigrationState(claimed.id, guarded.state, {
        failureReason: guarded.refusal,
        completedAt: new Date().toISOString(),
      });
      continue;
    }
    if (!request) {
      console.error(`[manager] No queued request for migration ${claimed.id}`);
      updateMigrationState(claimed.id, undispatchedState(claimed.id), {
        failureReason: "Queued migration request lost (internal error)",
        completedAt: new Date().toISOString(),
      });
      continue;
    }
    if (
      launchClaimedMigration(claimed.id, request, launchPipeline) &&
      claimed.migration.targetPlatform === "ghes" &&
      hasStepSinceRestart(claimed.id, WAITING_FOR_REVIEW)
    ) {
      broadcastMigrationEvent(
        claimed.id,
        insertLifecycleStep(
          claimed.id,
          "GHES migration launched. Earlier imports may still need administrator review.",
        ),
      );
    }
  }
}

// The application installs its current grant, credential and destination checks at startup.
type GroupMemberPolicy = (member: Migration) => boolean;
export let authorizeGroupedMember: GroupMemberPolicy = () => false;
export function setGroupedMemberPolicy(policy: GroupMemberPolicy) {
  const previous = authorizeGroupedMember;
  authorizeGroupedMember = policy;
  return previous;
}

// Recheck the original admission in place. A fresh dispatch would reject the
// preparing checkpoint, and must never be used to replay it after recovery.
export function prepareRetryPolicy(
  claims: Claims,
  admitted: Migration[],
  grouped: boolean,
  authorizeOwned?: (member: Migration) => CreateMigrationRequest,
): PrepareRetryPolicy {
  const digest = ownedImportDigest(admitted);
  const leader = admitted[0]!;
  return {
    ownsClaim: () => claims.every(({ id, token }) => activeMigrationRuns.owns(id, token)),
    authorized() {
      const current = claims.map(({ id }) => getMigration(id)!);
      if (
        ownedImportDigest(current) !== digest ||
        targetListError(requireMigrationTargetProfile(leader.targetProfileId), leader.targetOrg)
      )
        return false;
      if (grouped) {
        const ids = groupedImportMembers(leader.id);
        if (
          ids.length !== claims.length ||
          ids.some((id, i) => claims[i]!.id !== id) ||
          !hasAdmittedImportMembership(current)
        )
          return false;
      } else if (isGroupedImportMember(leader.id)) return false;
      return current.every(
        (member, i) =>
          member.startedAt === admitted[i]!.startedAt &&
          ["pending", "running"].includes(member.state) &&
          !hasContradictoryRouteEvidence(member.id) &&
          (i === 0 || !hasSavedRemoteWork(member.id)) &&
          (member.ownerUserId !== undefined
            ? !!authorizeOwned?.(member)
            : authorizeGroupedMember(member)),
      );
    },
  };
}

function nextApplianceMembers() {
  for (let verification = nextVerification(); verification; verification = nextVerification()) {
    const ids = verificationMemberIds(verification);
    if (ids.length) return { ids, verification };
  }
  const candidate = getNextQueuedMigration(false, true);
  return {
    ids: candidate?.migration ? groupedImportMembers(candidate.id) : [],
    verification: undefined,
  };
}

// Verification finalization and fresh shared imports compete for the same
// appliance slot and hold their tokens until settlement.
export function claimNextGroupedImport() {
  const owned: ({ id: string } & RunRegistration)[] = [];
  let committed = false;
  try {
    committed = getDb()
      .transaction(() => {
        if (ghesBusy() || getCapacityUsage() >= MAX_CONCURRENT_MIGRATIONS) return false;
        const { ids, verification } = nextApplianceMembers();
        if (!ids.length) return true;
        for (const id of ids) {
          const member = getMigration(id);
          if (
            !member ||
            (verification
              ? member.state !== "awaiting_verification"
              : member.state !== "queued" || isBatchAdmissionBlocked(member))
          )
            return false;
          const run = activeMigrationRuns.claim(id);
          if (!run) return false;
          owned.push({ id, ...run });
        }
        if (!verification) for (const id of ids) updateMigrationState(id, "pending");
        return true;
      })
      .immediate();
    return committed && owned.length ? owned : null;
  } finally {
    // SQLite rollback cannot release in-memory run tokens.
    if (!committed) for (const member of owned) activeMigrationRuns.finish(member.id, member.token);
  }
}

// The caller authorizes every member. No executor is started by this transition.
export function requeueGroupedMapping(
  memberId: string,
  authorize = authorizeGroupedMember,
): boolean {
  const db = getDb();
  return db
    .transaction(() => {
      const ids = groupedImportMembers(memberId);
      const leader = ids[0];
      if (
        !leader ||
        !hasGroupedMappingCheckpoint(leader) ||
        ids.some((id) => {
          const member = getMigration(id);
          return (
            activeMigrationRuns.hasClaim(id) ||
            member?.state !== "reconciliation_required" ||
            !authorize(member) ||
            (id === leader && !!localReviewDecisions(member)?.length) ||
            (id !== leader && hasSavedRemoteWork(id))
          );
        })
      )
        return false;
      for (const id of ids)
        db.query(
          "UPDATE migrations SET state = 'queued', failure_reason = NULL, completed_at = NULL WHERE id = ?",
        ).run(id);
      return true;
    })
    .immediate();
}
