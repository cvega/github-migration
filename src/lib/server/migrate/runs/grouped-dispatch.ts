import type { CreateMigrationRequest, Migration, MigrationEvent } from "$lib/migrate/types";
import { isTerminalMigrationState } from "$lib/migration-state";
import { getDb } from "$lib/server/core/db";
import { enqueueDestinationCounts } from "../database/destination-counts";
import { insertEvent } from "../database/events";
import { releaseReviewedAttempt } from "../database/ghes-slot";
import {
  groupedImportMembers,
  hasAdmittedImportMembership,
  hasGroupedMappingCheckpoint,
} from "../database/grouped-imports";
import { getMigration, hasSavedRemoteWork, updateMigrationState } from "../database/migrations";
import {
  approvedVerificationMembers,
  claimVerificationSend,
  readVerification,
  retainUnclaimedVerification,
} from "../database/verification-hold";
import { requestForMigration } from "../validate";
import { activeMigrationRuns, type Claims } from "./active";
import { guardDispatch } from "./dispatch-guard";
import {
  broadcastMigrationEvent,
  closeMigrationEventStream,
  emitGroupedStep,
  insertLifecycleStep,
} from "./events";
import { authorizeGroupedMember, claimNextGroupedImport, prepareRetryPolicy } from "./queue";

type OwnedPolicy = (member: Migration) => CreateMigrationRequest;

type ReviewPolicy = (members: Migration[]) => boolean;

function runGroup(claims: Claims, authorizeOwned?: OwnedPolicy, authorizeReview?: ReviewPolicy) {
  const ids = groupedImportMembers(claims[0]!.id);
  const members = claims.map(({ id }) => getMigration(id)!);
  if (
    ids.length !== claims.length ||
    members.some((member, i) => member.id !== ids[i]) ||
    !hasAdmittedImportMembership(members)
  )
    throw new Error("Shared import membership changed");
  if (
    members[0]?.ownerUserId &&
    hasGroupedMappingCheckpoint(members[0].id) &&
    !authorizeReview?.(members)
  )
    throw new Error("Shared import review changed");
  const guarded = claims.map(({ id }, index) => {
    const member = members[index]!;
    const decision = guardDispatch(member, "group");
    if (
      decision.refusal !== null ||
      (index > 0 && hasSavedRemoteWork(id)) ||
      (member.ownerUserId !== undefined
        ? !authorizeOwned?.(member)
        : !authorizeGroupedMember(member))
    )
      throw new Error("Shared import authorization or destination changed");
    return decision;
  });
  const { migration, executor } = guarded[0]!;
  if (
    guarded.some(
      ({ migration: m }) =>
        m.batchId !== migration.batchId ||
        m.ownerUserId !== migration.ownerUserId ||
        m.sourceApiUrl !== migration.sourceApiUrl ||
        m.sourceProvider !== migration.sourceProvider ||
        m.targetProfileId !== migration.targetProfileId ||
        m.targetOrg !== migration.targetOrg,
    )
  )
    throw new Error("Shared import scope changed");
  return executor.run({
    ...requestForMigration(migration),
    id: migration.id,
    claims,
    prepareRetry: prepareRetryPolicy(claims, members, true, authorizeOwned),
    emit: (event) => emitGroupedStep(claims, event),
  });
}

export function authorizeVerificationMember(member: Migration, authorizeOwned?: OwnedPolicy) {
  return (
    guardDispatch(member, "verification").refusal === null &&
    (member.ownerUserId ? !!authorizeOwned?.(member) : authorizeGroupedMember(member))
  );
}

function runVerification(claims: Claims, authorizeOwned?: OwnedPolicy) {
  const id = claims[0]!.id;
  const authorize = (member: Migration) => authorizeVerificationMember(member, authorizeOwned);
  const saved = readVerification(id);
  const leader = saved && approvedVerificationMembers(saved, authorize)?.[0];
  if (!leader) throw new Error("Verification authorization changed");
  const guarded = guardDispatch(leader, "verification");
  if (guarded.refusal !== null) throw new Error("Verification destination changed");
  return guarded.executor.run({
    ...requestForMigration(guarded.migration),
    id,
    claims,
    verification: (config, send, current) =>
      claimVerificationSend(id, claims, config, authorize, send, current),
    emit: (event) => emitGroupedStep(claims, event),
  });
}

function releaseMode(claims: Claims, cancelled: boolean) {
  if (!cancelled) return claims.some((c) => c.signal.aborted) ? undefined : "review";

  const ids = groupedImportMembers(claims[0]!.id);
  const wholeCancellation =
    ids.length === claims.length &&
    claims.every(
      ({ id, token, signal }, i) =>
        id === ids[i] &&
        signal.aborted &&
        activeMigrationRuns.signalFor(id, token) === signal &&
        getMigration(id)?.state === "cancelling",
    );
  return wholeCancellation ? "cancellation" : undefined;
}

function groupSettlementMessage(
  state: Migration["state"],
  verification: boolean,
  result?: Migration,
) {
  if (result?.failureReason) return result.failureReason;
  if (result) return `Shared import ${state}`;
  return verification
    ? "Verification authorization or checkpoint changed. Check the saved import before continuing."
    : "Shared import dispatch stopped. Check the saved destination, authorization and checkpoints.";
}

function groupSettlementState(claims: Claims, result?: Migration) {
  const uncertain = claims.some((c) => hasSavedRemoteWork(c.id));
  const cancelled = claims.some((c) => getMigration(c.id)?.state === "cancelling");
  const fallback = uncertain ? "reconciliation_required" : cancelled ? "cancelled" : "failed";
  const state =
    cancelled && result && result.state !== "cancelled"
      ? "reconciliation_required"
      : (result?.state ?? fallback);
  return { state, cancelled };
}

export function settleGroup(claims: Claims, result?: Migration, verification = false) {
  if (!claims.every((c) => activeMigrationRuns.owns(c.id, c.token))) return;
  if (
    verification
      ? result?.state !== "succeeded" && retainUnclaimedVerification(claims)
      : claims.every(({ id }) => getMigration(id)?.state === "awaiting_verification")
  ) {
    for (const { id } of claims) closeMigrationEventStream(id, "awaiting_verification");
    return;
  }
  if (
    result?.state !== "succeeded" &&
    claims.some((c) => activeMigrationRuns.isRetired(c.id, c.token))
  )
    return;
  const { state, cancelled } = groupSettlementState(claims, result);
  const message = groupSettlementMessage(state, verification, result);
  const completedAt = new Date().toISOString();
  const events = getDb()
    .transaction(() => {
      const mode = result?.state === "reconciliation_required" && releaseMode(claims, cancelled);
      const recorded = claims.map(({ id }) => {
        const member = getMigration(id)!;
        // Archive checks already persisted the failing repository's individual diagnostic.
        const reason = isTerminalMigrationState(member.state)
          ? (member.failureReason ?? message)
          : message;
        updateMigrationState(id, state, {
          failureReason: state === "succeeded" ? undefined : reason,
          completedAt,
          elapsedSeconds: result?.elapsedSeconds ?? undefined,
          targetCounts: claims.length === 1 ? (result?.targetCounts ?? undefined) : undefined,
        });
        if (state === "succeeded") enqueueDestinationCounts(id);
        if (state !== "failed" && state !== "reconciliation_required")
          return insertLifecycleStep(id, message);
        const event: MigrationEvent = {
          migrationId: id,
          eventType: "failure",
          phase: "FAILED",
          payload: { error: reason },
          createdAt: completedAt,
        };
        event.id = insertEvent(event);
        return event;
      });
      if (mode) releaseReviewedAttempt(claims[0]!.id, claims[0]!.signal, mode);
      return recorded;
    })
    .immediate();
  for (const event of events) {
    broadcastMigrationEvent(event.migrationId, event);
    closeMigrationEventStream(event.migrationId, state);
  }
}

export function launchGroupedImport(
  drain: () => void,
  authorizeOwned?: OwnedPolicy,
  authorizeReview?: ReviewPolicy,
) {
  const claims = claimNextGroupedImport();
  if (!claims) return;
  const verification = getMigration(claims[0]!.id)?.state === "awaiting_verification";
  const promise = Promise.resolve()
    .then(() =>
      verification
        ? runVerification(claims, authorizeOwned)
        : runGroup(claims, authorizeOwned, authorizeReview),
    )
    .then(
      (result) => settleGroup(claims, result, verification),
      () => settleGroup(claims, undefined, verification),
    )
    .finally(() => {
      for (const claim of claims) activeMigrationRuns.finish(claim.id, claim.token);
      drain();
    });
  for (const claim of claims) activeMigrationRuns.attach(claim.id, claim.token, promise);
}
