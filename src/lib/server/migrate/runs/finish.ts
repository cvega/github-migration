import type { Migration, MigrationState } from "$lib/migrate/types";
import { isTerminalMigrationState } from "$lib/migration-state";
import { configIssueOf } from "$lib/server/core/config-issue";
import { getDb } from "$lib/server/core/db";
import { publicFailureMessage } from "$lib/server/core/safe-error";
import { releaseReviewedAttempt } from "../database/ghes-slot";
import { getGhesImportJobByMigrationId } from "../database/import-jobs";
import {
  getMigration,
  hasUnresolvedRemoteWork,
  updateMigrationState,
} from "../database/migrations";
import { migrationLogUrl } from "../github/log-url";
import { activeMigrationRuns } from "./active";
import { broadcastMigrationEvent, closeMigrationEventStream, insertLifecycleStep } from "./events";

import { recordExistingGhesQueueHold } from "./queue";

export interface MigrationRunFinisher {
  settleResult(id: string, runToken: symbol, result: Migration): void;
  settleError(id: string, runToken: symbol, error: unknown): void;
}

function finish(
  drainQueue: () => void,
  id: string,
  runToken: symbol,
  closeState?: MigrationState,
): void {
  if (closeState === "cancelled" || closeState === "reconciliation_required") {
    const message =
      closeState === "cancelled"
        ? "Migration cancelled"
        : getGhesImportJobByMigrationId(id)?.phase === "archive_review"
          ? "Export kept for identity decisions before upload"
          : "Remote migration status requires review before restart";
    broadcastMigrationEvent(id, insertLifecycleStep(id, message));
  }
  if (closeState === "reconciliation_required") recordExistingGhesQueueHold(id);
  if (closeState) closeMigrationEventStream(id, closeState);
  activeMigrationRuns.finish(id, runToken);
  drainQueue();
}

function settleCancellation(id: string, result: Migration): MigrationState {
  const state = result.state === "cancelled" ? "cancelled" : "reconciliation_required";
  updateMigrationState(id, state, {
    failureReason:
      state === "reconciliation_required"
        ? "Migration settled remotely while cancellation was pending"
        : undefined,
    completedAt: result.completedAt ?? new Date().toISOString(),
  });
  return state;
}

function storeResult(id: string, result: Migration, current: Migration | null): MigrationState {
  const settled = updateMigrationState(
    id,
    result.state,
    {
      githubMigrationId: result.githubMigrationId ?? undefined,
      sourceCounts: result.sourceCounts ?? undefined,
      targetCounts: result.state === "succeeded" ? result.targetCounts : undefined,
      warningsCount: result.warningsCount || undefined,
      completedAt: result.completedAt ?? undefined,
      elapsedSeconds: result.elapsedSeconds ?? undefined,
      failureReason: result.failureReason ?? undefined,
      migrationLogUrl: current
        ? (migrationLogUrl(result.migrationLogUrl, current.targetApiUrl) ?? undefined)
        : undefined,
    },
    true,
  );
  if (!settled && getMigration(id)?.state === "cancelling") return settleCancellation(id, result);
  return result.state;
}

function settleOwnedResult(
  id: string,
  result: Migration,
  current: Migration | null,
): MigrationState {
  if (current?.state === "cancelling") return settleCancellation(id, result);
  if (current && isTerminalMigrationState(current.state)) {
    if (
      current.state === "succeeded" &&
      result.state === "succeeded" &&
      !current.targetCounts &&
      result.targetCounts
    ) {
      updateMigrationState(id, current.state, { targetCounts: result.targetCounts });
    }
    return current.state;
  }
  return storeResult(id, result, current);
}

// A run retired for shutdown has no outcome to record: the checkpoint stays
// for recovery, which resumes monitoring or requires reconciliation. A
// genuinely completed import is still recorded.
function settleResult(
  drainQueue: () => void,
  id: string,
  runToken: symbol,
  result: Migration,
): void {
  if (!activeMigrationRuns.owns(id, runToken)) return;
  if (activeMigrationRuns.isRetired(id, runToken) && result.state !== "succeeded") {
    activeMigrationRuns.finish(id, runToken);
    return;
  }

  const state = getDb().transaction(() => {
    const current = getMigration(id);
    const outcome = settleOwnedResult(id, result, current);
    if (outcome === "reconciliation_required" && result.state === outcome)
      releaseReviewedAttempt(
        id,
        activeMigrationRuns.signalFor(id, runToken),
        current?.state === "cancelling" ? "cancellation" : "review",
      );
    return outcome;
  })();
  finish(drainQueue, id, runToken, isTerminalMigrationState(state) ? state : undefined);
}

function settleError(drainQueue: () => void, id: string, runToken: symbol, error: unknown): void {
  if (!activeMigrationRuns.owns(id, runToken)) return;
  if (getMigration(id)?.state === "awaiting_verification") {
    finish(drainQueue, id, runToken, "awaiting_verification");
    return;
  }
  if (activeMigrationRuns.isRetired(id, runToken)) {
    activeMigrationRuns.finish(id, runToken);
    return;
  }

  const state = hasUnresolvedRemoteWork(id) ? "reconciliation_required" : "failed";
  // Provider errors can retain GraphQL variables, headers and signed URLs.
  const failureReason =
    configIssueOf(error)?.text ??
    publicFailureMessage(
      error,
      state === "reconciliation_required"
        ? "Unexpected executor failure with unresolved remote work; review the source and target before restarting"
        : "Unexpected executor failure before a final result was recorded; check the source and target before restarting",
    );
  console.error(`[migrate] ${id}: ${failureReason}`);
  const settled = updateMigrationState(
    id,
    state,
    { failureReason, completedAt: new Date().toISOString() },
    true,
  );
  const finalState =
    !settled && getMigration(id)?.state === "cancelling" ? "reconciliation_required" : state;
  if (!settled && finalState === "reconciliation_required") {
    updateMigrationState(id, finalState, {
      failureReason,
      completedAt: new Date().toISOString(),
    });
  }
  finish(drainQueue, id, runToken, finalState);
}

export function createMigrationRunFinisher(drainQueue: () => void): MigrationRunFinisher {
  return {
    settleResult: (id, token, result) => settleResult(drainQueue, id, token, result),
    settleError: (id, token, error) => settleError(drainQueue, id, token, error),
  };
}
