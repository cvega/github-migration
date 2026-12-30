import type {
  BatchListItem,
  BatchMigrationRequest,
  BatchSummary,
  CreateMigrationRequest,
  Migration,
  MigrationEvent,
  PaginatedResult,
  PaginationParams,
  RestartMigrationRequest,
} from "$lib/migrate/types";
import { isExecutingMigrationState } from "$lib/migration-state";
import { supportsMigrationTarget } from "$lib/migration-target";
import { validateCredentialScope } from "$lib/server/core/credential-scope";
import { getDb } from "$lib/server/core/db";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { admittedVisibility, VisibilityError } from "$lib/server/core/target-visibility";
import { getMigrationTargetProfile, requireMigrationTargetProfile } from "$lib/server/core/targets";
import { getMigrationExecutor, getSourceProviderAdapter } from "$lib/source-provider";
import { normalizedBatchRequests } from "./batch-requests";
import {
  getBatchItemKeys,
  getBatchListItem,
  getBatchMigrations,
  getBatchMigrationsPaginated,
  getBatchSummary,
  getRestartableBatchSourceProviderValues,
} from "./database/batches";
import { CONTRADICTORY_ROUTE_EVIDENCE_REASON } from "./database/columns";
import { insertEvent } from "./database/events";
import {
  bindOwnedImport,
  groupedArchiveFailures,
  groupedImportMembers,
  hasAdmittedImportMembership,
  hasCheckedImportExport,
  hasFreshExportCheckpoint,
  isGroupedImportMember,
  localReviewDecisions,
  markCheckedExportForRestart,
  saveGroupedImportPlan,
} from "./database/grouped-imports";
import {
  getGhesImportJobByMigrationId,
  updateGhesImportJobCheckpoint,
} from "./database/import-jobs";
import {
  claimMigrationCancellation,
  claimQueuedMigrationCancellation,
  getBatchMigrationByItem,
  getMigration,
  hasContradictoryRouteEvidence,
  hasUnexpectedDispatchCheckpoint,
  hasUnresolvedRemoteWork,
  insertMigration,
  markMigrationReviewed,
  type RoleSnapshot,
  requiresManualImportReview,
  resetMigration,
  updateMigrationSourceSize,
  updateMigrationState,
} from "./database/migrations";
import { planGhesImports } from "./ghes/import-plan";
import { AFTER_IMPORT_PHASES, MANUAL_IMPORT_REVIEW } from "./ghes/job";
import { newMigrationRecord } from "./migration-record";
import { resolveEffectiveSourceApiUrl } from "./ports/source-runtime";
import { activeMigrationRuns } from "./runs/active";
import { guardDispatch } from "./runs/dispatch-guard";
import {
  broadcastMigrationEvent,
  closeMigrationEventStream,
  createMigrationEventHandler,
  insertLifecycleStep,
} from "./runs/events";
import { createMigrationRunFinisher } from "./runs/finish";
import { authorizeVerificationMember, launchGroupedImport } from "./runs/grouped-dispatch";
import {
  authorizeGroupedMember,
  drainMigrationQueue,
  launchClaimedMigration,
  prepareRetryPolicy,
  recordGhesQueueHold,
  shouldQueueMigration,
} from "./runs/queue";
import { recoverMigrationRuns } from "./runs/recovery";
import { watchRunnerReceipts } from "./runs/runner-recovery";
import { auditSourceTlsOverride } from "./runs/source-tls-audit";
import { SavedDestinationError } from "./saved-destination";
import {
  determineAuthModeFromRequest,
  migrationTlsPolicyError,
  requestForMigration,
  requireCredentialScope,
  safeParsePersistedRequestOptions,
  serializeRequestOptions,
} from "./validate";

export function drainQueue(): void {
  if (activeMigrationRuns.retiring) return;
  launchGroupedImport(drainQueue, ownedRequest, ownedRestartPolicy?.allowsReview);
  drainMigrationQueue(launchPipeline);
  watchRunnerReceipts(drainQueue);
}

class MigrationAdmissionClosed extends Error {
  constructor() {
    super("Migration admission is closed while the server is stopping; retry shortly");
  }
}

function requireAdmission(): void {
  if (activeMigrationRuns.retiring) throw new MigrationAdmissionClosed();
}

const RETIREMENT_SETTLE_MS = 5_000;

/**
 * Stop admitting migrations, abort live runs without cancelling remote imports,
 * and wait for them to settle. Resolves false when a run is still active at the
 * deadline, in which case the data directory must not be handed over.
 */
export function retireMigrations(timeoutMs: number = RETIREMENT_SETTLE_MS): Promise<boolean> {
  return activeMigrationRuns.retire(timeoutMs);
}

/** Reopen admission after a successor instance initialized in this process. */
export function reopenMigrationAdmission(): void {
  activeMigrationRuns.reopen();
}

const finisher = createMigrationRunFinisher(drainQueue);

// The composition root supplies the cross-domain inventory/grant check. Never
// treat an unset policy (including during recovery) as administrator access.
type OwnedDispatchPolicy = (migration: Migration) => CreateMigrationRequest;
let ownedDispatchPolicy: OwnedDispatchPolicy | undefined;
type OwnedRestartPolicy = {
  allowsReview: (members: Migration[]) => boolean;
  allowsImport: (members: Migration[], owner?: string) => boolean;
  allowsMember: (member: Migration) => boolean;
};
let ownedRestartPolicy: OwnedRestartPolicy | undefined;
export function setOwnedDispatchPolicy(
  policy: OwnedDispatchPolicy,
  restartPolicy: OwnedRestartPolicy,
): void {
  ownedRestartPolicy = restartPolicy;
  ownedDispatchPolicy = policy;
}

function ownedRequest(migration: Migration): CreateMigrationRequest {
  if (!ownedDispatchPolicy) throw new Error("Operator migration policy unavailable");
  const request = ownedDispatchPolicy(migration);
  const saved = safeParsePersistedRequestOptions(migration.requestOptions);
  return {
    ...request,
    policyPeople: saved?.policyPeople,
    assignedPeople: saved?.assignedPeople,
    targetRepoVisibility: saved?.targetRepoVisibility,
    holdForVerification: saved?.holdForVerification,
  };
}

export function authorizeHeldMigration(member: Migration) {
  return authorizeVerificationMember(member, ownedRequest);
}

function requireCurrentArchiveScope(migration: Migration) {
  if (
    !migration.ownerUserId &&
    localReviewDecisions(migration) &&
    !authorizeGroupedMember(migration)
  )
    throw new MigrationRestartConflict("Migration authorization changed before continuation");
}

function launchPipeline(id: string, request: CreateMigrationRequest): boolean {
  const stored = getMigration(id);
  if (!stored) throw new Error("Migration not found");
  // Clients are built from the resolved destination, never from the stored columns.
  const guarded = guardDispatch(stored, "queue");
  if (guarded.refusal !== null) throw new SavedDestinationError(guarded.refusal);
  const { migration, executor } = guarded;
  const registration = activeMigrationRuns.claim(id, migration.state === "cancelling");
  if (!registration) return false;
  const promise = Promise.resolve()
    .then(() => {
      requireCurrentArchiveScope(migration);
      const effective =
        migration.ownerUserId !== undefined
          ? ownedRequest(migration)
          : requestForMigration(migration, request);
      const error = migrationTlsPolicyError(effective);
      if (effective.noSslVerify)
        auditSourceTlsOverride(migration, "dispatch", error ? "denied" : "allowed", undefined);
      if (error) throw new Error(error);
      return executor.run({
        ...effective,
        prepareRetry:
          migration.targetPlatform === "ghes"
            ? prepareRetryPolicy([{ id, ...registration }], [migration], false, ownedRequest)
            : undefined,
        id,
        signal: registration.signal,
        emit: createMigrationEventHandler(id, registration.token),
      });
    })
    .then((result) => finisher.settleResult(id, registration.token, result))
    .catch((error) => finisher.settleError(id, registration.token, error));
  activeMigrationRuns.attach(id, registration.token, promise);
  return true;
}

function launchRecoveredPipeline(stored: Migration): boolean {
  const guarded = guardDispatch(stored, "recovery");
  if (guarded.refusal !== null) {
    // Only the outcome is recorded; saved options, IDs and checkpoints stay for review.
    updateMigrationState(stored.id, guarded.state, {
      failureReason: guarded.refusal,
      completedAt: new Date().toISOString(),
    });
    return false;
  }
  const { migration, executor } = guarded;
  const registration = activeMigrationRuns.claim(migration.id);
  if (!registration) return false;
  const promise = Promise.resolve()
    .then(() => {
      requireCurrentArchiveScope(migration);
      let resumable = migration;
      if (migration.ownerUserId !== undefined) {
        try {
          const request = ownedRequest(migration);
          resumable = { ...migration, requestOptions: serializeRequestOptions(request) };
        } catch {
          // A recovered job may already have remote side effects.
          return {
            ...migration,
            state: "reconciliation_required" as const,
            failureReason: "Operator migration authorization no longer permits recovery",
            completedAt: new Date().toISOString(),
          };
        }
      }
      const options = safeParsePersistedRequestOptions(resumable.requestOptions);
      if (options?.noSslVerify) {
        const error = migrationTlsPolicyError(requestForMigration(resumable, options));
        auditSourceTlsOverride(resumable, "recovery", error ? "denied" : "allowed", undefined);
        if (error)
          return {
            ...resumable,
            state: "reconciliation_required" as const,
            failureReason: error,
            completedAt: new Date().toISOString(),
          };
      }
      return executor.resume(
        resumable,
        createMigrationEventHandler(migration.id, registration.token),
        registration.signal,
      );
    })
    .then((result) => finisher.settleResult(migration.id, registration.token, result))
    .catch((error) => finisher.settleError(migration.id, registration.token, error));
  activeMigrationRuns.attach(migration.id, registration.token, promise);
  return true;
}

function requireStartRoute(
  request: Pick<
    CreateMigrationRequest,
    "sourceProvider" | "sourceApiUrl" | "targetProfileId" | "holdForVerification"
  >,
) {
  const sourceProvider = request.sourceProvider ?? "github";
  const target = requireMigrationTargetProfile(request.targetProfileId);
  if (request.holdForVerification && target.platform !== "ghes")
    throw new TypeError("Verification hold requires a GHES destination");
  if (!supportsMigrationTarget(sourceProvider, target.platform)) {
    throw new TypeError(
      `${getSourceProviderAdapter(sourceProvider).displayName} cannot target ${target.platform.toUpperCase()}`,
    );
  }
  const sourceApiUrl = resolveEffectiveSourceApiUrl(request);
  if (!supportsMigrationTarget(sourceProvider, target.platform, sourceApiUrl))
    throw new TypeError(`${sourceProvider} cannot migrate to ${target.platform}`);
  return { target, sourceApiUrl };
}

function newMigration(request: CreateMigrationRequest, batchId?: string): Migration {
  const sourceProvider = request.sourceProvider ?? "github";
  const { target, sourceApiUrl } = requireStartRoute(request);
  requireCredentialScope(request);
  return newMigrationRecord({
    id: Bun.randomUUIDv7(),
    batchId: batchId ?? null,
    state: "pending",
    sourceProvider,
    sourceApiUrl,
    sourceRepo: request.sourceRepo,
    targetProfile: target,
    targetOrg: request.targetOrg,
    targetRepo: request.targetRepo,
  });
}

function enqueueOwnedMember(
  ownerUserId: string,
  input: CreateMigrationRequest,
  batchId: string,
  shared: boolean,
  roles?: RoleSnapshot,
) {
  const migration = newMigration(input, batchId);
  migration.ownerUserId = ownerUserId;
  const request = ownedRequest(migration);
  request.holdForVerification = input.holdForVerification;
  request.policyPeople = input.policyPeople;
  request.assignedPeople = input.assignedPeople;
  if (shared) request.profileRunId = input.profileRunId;
  request.targetRepoVisibility = admittedVisibility(
    request.targetProfileId,
    input.targetRepoVisibility,
  );
  migration.state = "queued";
  migration.authMode = determineAuthModeFromRequest(request);
  migration.requestOptions = serializeRequestOptions(request);
  insertMigration(migration, shared, roles?.(migration, input.profileRunId));
  recordGhesQueueHold(migration);
  return { migration, request };
}

/** Commit the complete batch and its ownership before making any item runnable. */
export function enqueueOwnedBatch(
  ownerUserId: string,
  requests: (CreateMigrationRequest & { targetRepo: string })[],
  groupRepositories = false,
  admission?: {
    admit(batchId: string): void;
    readSize: NonNullable<Parameters<typeof planGhesImports>[1]>;
    reviewedGroups?: NonNullable<Parameters<typeof planGhesImports>[2]>;
  },
  roles?: RoleSnapshot,
) {
  requireAdmission();
  const first = requests[0];
  if (!ownerUserId || !first) throw new Error("Empty operator batch");
  if (requests.some((input) => !!input.holdForVerification !== !!first.holdForVerification))
    throw new TypeError("Batch members must use the same verification hold policy");
  const batchId = Bun.randomUUIDv7();
  const { target, sourceApiUrl } = requireStartRoute(first);
  const { queued, shared } = getDb()
    .transaction(() => {
      admission?.admit(batchId);
      const plan =
        groupRepositories &&
        planGhesImports(
          {
            sourceProvider: first.sourceProvider ?? "github",
            sourceApiUrl,
            targetPlatform: target.platform,
            targetOrg: first.targetOrg,
            items: requests,
          },
          admission?.readSize,
          admission?.reviewedGroups,
        );
      const jobs = requests.map((input) =>
        enqueueOwnedMember(ownerUserId, input, batchId, !!plan, roles),
      );
      if (plan) {
        const byPath = new Map(
          jobs.map(({ migration, request }) => [request.sourceRepo, migration]),
        );
        const ids = plan.imports.map(({ repositories }) => {
          const members = repositories.map(({ sourceRepo, sizeBytes }) => {
            const member = byPath.get(sourceRepo)!;
            updateMigrationSourceSize(member.id, Math.ceil(sizeBytes / 1024));
            return member;
          });
          bindOwnedImport(members);
          return members.map(({ id }) => id);
        });
        saveGroupedImportPlan(batchId, ids);
      }
      return { queued: jobs, shared: !!plan };
    })
    .immediate();
  if (!shared)
    for (const { migration, request } of queued) activeMigrationRuns.enqueue(migration.id, request);
  drainQueue();
  return { batchId, jobIds: queued.map(({ migration }) => migration.id) };
}

function admittedMigration(input: CreateMigrationRequest, batchId?: string) {
  const migration = newMigration(input, batchId);
  const request = {
    ...input,
    targetRepoVisibility: admittedVisibility(migration.targetProfileId, input.targetRepoVisibility),
  };
  migration.requestOptions = serializeRequestOptions(requestForMigration(migration, request));
  migration.authMode = determineAuthModeFromRequest(request);
  return { migration, request };
}

export function start(
  request: CreateMigrationRequest,
  batchId?: string,
  actorUserId?: string | null,
  groupRepositories?: boolean,
  roles?: RoleSnapshot,
): Migration {
  requireAdmission();
  const admitted = admittedMigration(request, batchId);
  const { migration } = admitted;
  request = admitted.request;
  let queued = false;
  let existing: Migration | null = null;
  getDb().transaction(() => {
    if (shouldQueueMigration(migration)) {
      queued = true;
      migration.state = "queued";
    }
    try {
      insertMigration(migration, groupRepositories, roles?.(migration));
    } catch (error) {
      existing = batchId
        ? getBatchMigrationByItem(
            batchId,
            migration.sourceOrg,
            migration.sourceRepo,
            migration.targetRepo,
          )
        : null;
      if (!existing) throw error;
    }
    if (!existing && queued) recordGhesQueueHold(migration);
    if (!existing && request.noSslVerify)
      auditSourceTlsOverride(migration, "start", "admitted", actorUserId);
  })();
  if (existing) return existing;
  if (queued) activeMigrationRuns.enqueue(migration.id, request);
  else if (!launchClaimedMigration(migration.id, request, launchPipeline))
    throw new Error("Migration could not be launched");
  return migration;
}

type CancelPolicy = (members: Migration[], grouped: boolean) => boolean;

export function cancel(migrationId: string, authorize?: CancelPolicy): boolean {
  return cancelMembers(migrationId, authorize) > 0;
}

function cancelMembers(id: string, authorize?: CancelPolicy): number {
  const db = getDb();
  const cancelled = db
    .transaction(() => {
      const grouped = isGroupedImportMember(id);
      const ids = grouped ? groupedImportMembers(id) : [id];
      if (!ids.includes(id)) return [];
      const members = ids.map(getMigration);
      if (!members.every((member): member is Migration => member !== null)) return [];
      if (authorize && !authorize(members, grouped)) return [];
      for (const member of members) {
        if (
          !supportsMigrationTarget(
            member.sourceProvider,
            member.targetPlatform,
            member.sourceApiUrl,
          )
        )
          return [];
        const queued = member.state === "queued";
        if (!queued && !isExecutingMigrationState(member.state)) return [];
        if (
          grouped &&
          (activeMigrationRuns.hasClaim(member.id) === queued ||
            (queued && hasUnresolvedRemoteWork(member.id) && !hasFreshExportCheckpoint(member.id)))
        )
          return [];
      }
      return members.map((member) => {
        const migrationId = member.id;
        const queued = member.state === "queued";
        const claim = queued ? claimQueuedMigrationCancellation : claimMigrationCancellation;
        if (!claim(migrationId)) throw new Error("Migration cancellation claim changed");
        const event = insertLifecycleStep(
          migrationId,
          queued
            ? "Queued migration cancelled before execution"
            : "Migration cancellation requested",
        );
        return { migrationId, queued, event };
      });
    })
    .immediate();
  for (const { migrationId, queued, event } of cancelled) {
    broadcastMigrationEvent(migrationId, event);
    if (queued) {
      activeMigrationRuns.dropQueued(migrationId);
      closeMigrationEventStream(migrationId, "cancelled");
    } else activeMigrationRuns.abort(migrationId);
  }
  return cancelled.length;
}

export class MigrationRestartConflict extends Error {}

function restartRequest(
  existing: Migration,
  credentials: RestartMigrationRequest,
): CreateMigrationRequest {
  const stored = safeParsePersistedRequestOptions(existing.requestOptions);
  return requestForMigration(existing, { ...stored, ...credentials });
}

function restartVisibility(
  existing: Migration,
  requested: RestartMigrationRequest["targetRepoVisibility"],
) {
  const saved = safeParsePersistedRequestOptions(existing.requestOptions)?.targetRepoVisibility;
  const selected = admittedVisibility(existing.targetProfileId, requested, saved);
  if (existing.targetPlatform === "ghes") {
    const job = getGhesImportJobByMigrationId(existing.id);
    // Audit and unlock continue the original import. Its recorded visibility is historical.
    if (job && AFTER_IMPORT_PHASES.includes(job.phase)) return saved;
  }
  return selected;
}

function requireRestartableMigration(migrationId: string) {
  const existing = getMigration(migrationId);
  if (!existing) throw new Error("Migration not found");
  if (
    !supportsMigrationTarget(
      existing.sourceProvider,
      existing.targetPlatform,
      existing.sourceApiUrl,
    )
  )
    throw new TypeError(`${existing.sourceProvider} cannot migrate to ${existing.targetPlatform}`);
  if (activeMigrationRuns.isActive(migrationId)) {
    throw new MigrationRestartConflict(
      "Cannot restart migration while its previous run is still stopping",
    );
  }
  if (existing.state !== "failed" && existing.state !== "cancelled") {
    throw new MigrationRestartConflict(`Cannot restart migration in state "${existing.state}"`);
  }
  if (existing.targetPlatform === "ghes" && requiresManualImportReview(migrationId))
    throw new MigrationRestartConflict(MANUAL_IMPORT_REVIEW);
  if (hasContradictoryRouteEvidence(migrationId))
    throw new MigrationRestartConflict(CONTRADICTORY_ROUTE_EVIDENCE_REASON);
  // Restart keeps the admitted destination; a missing or changed profile is never substituted.
  const target = getMigrationTargetProfile(existing.targetProfileId);
  if (target?.platform !== existing.targetPlatform || target.apiUrl !== existing.targetApiUrl)
    throw new MigrationRestartConflict(
      `The saved ${existing.targetPlatform.toUpperCase()} target is missing or changed. Restore the original destination before restarting.`,
    );
  // Before any request is rebuilt or the attempt reset: saved remote work resumes or is refused.
  const guarded = guardDispatch(existing, "restart");
  if (guarded.refusal !== null) {
    if (
      guarded.state === "reconciliation_required" &&
      (existing.targetPlatform === "ghes" ||
        hasUnexpectedDispatchCheckpoint(migrationId, "restart"))
    )
      updateMigrationState(migrationId, "reconciliation_required", {
        failureReason: guarded.refusal,
      });
    throw new MigrationRestartConflict(guarded.refusal);
  }
  return { existing, previousState: existing.state } as const;
}

function groupedRestartRequest(
  member: Migration,
  options: RestartMigrationRequest,
  authorize: (m: Migration) => boolean,
) {
  const id = member.id;
  if (
    (member.state !== "failed" && member.state !== "cancelled") ||
    activeMigrationRuns.hasClaim(id)
  )
    throw new MigrationRestartConflict("The whole import must be stopped before restarting");
  if (
    hasContradictoryRouteEvidence(id) ||
    (hasUnresolvedRemoteWork(id) && !hasCheckedImportExport(id) && !hasFreshExportCheckpoint(id))
  )
    throw new MigrationRestartConflict("The shared import has an unresolved checkpoint");
  const request = restartRequest(member, options);
  request.targetRepoVisibility = restartVisibility(member, options.targetRepoVisibility);
  const saved = serializeRequestOptions(request);
  if (!authorize(member) || !authorize({ ...member, requestOptions: saved }))
    throw new MigrationRestartConflict("A shared import member is no longer authorized");
  return {
    member,
    previousState: member.state,
    saved,
    authMode: determineAuthModeFromRequest(request),
  } as const;
}

function resetGroupedMember({
  member,
  previousState,
  saved,
  authMode,
}: ReturnType<typeof groupedRestartRequest>) {
  getDb()
    .query(
      "UPDATE migration_batch_items SET archive_missing = NULL, archive_problem = NULL WHERE migration_id = ?",
    )
    .run(member.id);
  if (!resetMigration(member.id, "queued", authMode, saved))
    throw new MigrationRestartConflict("A shared import member changed during restart");
  const event: MigrationEvent = {
    migrationId: member.id,
    eventType: "restart",
    phase: null,
    payload: {
      message: "Shared import queued for a fresh export",
      previousState,
    },
    createdAt: new Date().toISOString(),
  };
  event.id = insertEvent(event);
  return event;
}

function restartMembers(id: string, requestedOwner?: string) {
  const ids = groupedImportMembers(id);
  if (!ids.includes(id)) throw new MigrationRestartConflict("Repository excluded from this import");
  const members = ids.map(getMigration);
  if (!members.every((m): m is Migration => m !== null) || !hasAdmittedImportMembership(members))
    throw new MigrationRestartConflict("Shared import unavailable");
  const hasOwner = members.some((m) => m.ownerUserId !== undefined);
  const policy = hasOwner ? ownedRestartPolicy : undefined;
  if ((hasOwner || requestedOwner !== undefined) && !policy?.allowsImport(members, requestedOwner))
    throw new MigrationRestartConflict("Shared import unavailable");
  return { ids, members, policy };
}

function missingRestartMembers(id: string, members: Migration[]) {
  const ids = members.map((m) => m.id);
  if (!hasCheckedImportExport(ids[0]!) || members.some((m) => m.state !== "failed"))
    throw new MigrationRestartConflict("The shared import has an unresolved checkpoint");
  const missing = new Set(
    groupedArchiveFailures(id)
      .filter((r) => r.missing)
      .map((r) => r.id),
  );
  const retained = ids.filter((member) => !missing.has(member));
  if (!retained.length || retained.length === ids.length)
    throw new MigrationRestartConflict(
      "Choose a shared import with both missing and remaining repositories",
    );
  return missing;
}

export function restartGroup(
  id: string,
  options: RestartMigrationRequest,
  withoutMissing: boolean,
  requestedOwner?: string,
) {
  requireAdmission();
  const db = getDb();
  const events = db
    .transaction(() => {
      const { ids, members, policy } = restartMembers(id, requestedOwner);
      const missing = withoutMissing ? missingRestartMembers(id, members) : new Set<string>();
      const attempts = members.map((member) =>
        groupedRestartRequest(member, options, policy?.allowsMember ?? authorizeGroupedMember),
      );
      const updatePosition = db.query(
        "UPDATE migration_batch_items SET import_position = ? WHERE migration_id = ?",
      );
      // Keep the completed export with its original leader, including when that leader is excluded.
      if (hasCheckedImportExport(ids[0]!)) markCheckedExportForRestart(ids[0]!);
      for (const member of ids) if (missing.has(member)) updatePosition.run(null, member);
      const restarted: MigrationEvent[] = [];
      for (const attempt of attempts) {
        if (missing.has(attempt.member.id)) continue;
        updatePosition.run(restarted.length, attempt.member.id);
        restarted.push(resetGroupedMember(attempt));
      }
      // Request options participate in the admitted digest. Publish the new binding with the reset.
      if (policy)
        bindOwnedImport(
          attempts
            .filter(({ member }) => !missing.has(member.id))
            .map(({ member, saved }) => ({ ...member, requestOptions: saved })),
        );
      return restarted;
    })
    .immediate();
  for (const event of events) broadcastMigrationEvent(event.migrationId, event);
  drainQueue();
  return events.length;
}

export function restart(
  migrationId: string,
  credentials: RestartMigrationRequest,
  actorUserId?: string | null,
  withoutMissing = false,
): Migration {
  requireAdmission();
  if (isGroupedImportMember(migrationId)) {
    restartGroup(migrationId, credentials, withoutMissing);
    return getMigration(migrationId)!;
  }
  if (withoutMissing) throw new MigrationRestartConflict("This repository has no shared import");
  const { existing, previousState } = requireRestartableMigration(migrationId);
  const request =
    existing.ownerUserId !== undefined
      ? ownedRequest(existing)
      : restartRequest(existing, credentials);
  request.targetRepoVisibility = restartVisibility(existing, credentials.targetRepoVisibility);
  requireCredentialScope(request);
  const payload = {
    message: `Migration restarted (previously ${existing.state})`,
    previousState,
  };
  const event: MigrationEvent = {
    migrationId,
    eventType: "restart",
    phase: null,
    payload,
    createdAt: new Date().toISOString(),
  };
  let queued = false;
  getDb().transaction(() => {
    queued = shouldQueueMigration(existing);
    if (
      !resetMigration(
        migrationId,
        queued ? "queued" : "pending",
        determineAuthModeFromRequest(request),
        serializeRequestOptions(request),
      )
    )
      throw new Error("Migration was already claimed for restart");
    event.id = insertEvent(event);
    if (queued) recordGhesQueueHold(existing);
    if (request.noSslVerify) auditSourceTlsOverride(existing, "restart", "admitted", actorUserId);
  })();
  broadcastMigrationEvent(migrationId, event);
  if (queued) activeMigrationRuns.enqueue(migrationId, request);
  else if (!launchClaimedMigration(migrationId, request, launchPipeline))
    throw new Error("Migration restart could not be launched");
  const updated = getMigration(migrationId);
  if (!updated) throw new Error(`Migration ${migrationId} not found after restart`);
  return updated;
}

export function continueArchiveReview(id: string, authorize: (migration: Migration) => boolean) {
  requireAdmission();
  const request = getDb()
    .transaction(() => {
      const migration = getMigration(id);
      if (
        migration?.state !== "reconciliation_required" ||
        activeMigrationRuns.hasClaim(id) ||
        isGroupedImportMember(id) ||
        !authorize(migration) ||
        localReviewDecisions(migration)?.length !== 0 ||
        guardDispatch(migration, "queue").refusal !== null
      )
        return null;
      const request = restartRequest(migration, {});
      getDb()
        .query(
          "UPDATE migrations SET state = 'queued', failure_reason = NULL, completed_at = NULL WHERE id = ?",
        )
        .run(id);
      return request;
    })
    .immediate();
  if (!request) return false;
  activeMigrationRuns.enqueue(id, request);
  drainQueue();
  return true;
}

export function confirmRestart(migrationId: string, confirmation: string): Migration {
  const existing = getMigration(migrationId);
  if (!existing) throw new Error("Migration not found");
  const executable =
    supportsMigrationTarget(
      existing.sourceProvider,
      existing.targetPlatform,
      existing.sourceApiUrl,
    ) && !hasContradictoryRouteEvidence(migrationId);
  if (localReviewDecisions(existing))
    throw new MigrationRestartConflict("Resolve the archive decisions and continue the import.");
  const expected = `${existing.targetOrg}/${existing.targetRepo}`;
  if (isGroupedImportMember(migrationId))
    throw new MigrationRestartConflict("Review the whole shared import on the appliance");
  if (confirmation !== expected)
    throw new MigrationRestartConflict(`Confirmation must exactly match "${expected}"`);
  const event: MigrationEvent = {
    migrationId,
    eventType: "step",
    phase: null,
    payload: {
      confirmedInactive: true,
      message:
        executable && requiresManualImportReview(migrationId)
          ? `Manual review submitted: remote GHES operation reported inactive. ${MANUAL_IMPORT_REVIEW}`
          : executable
            ? "Manual review submitted: remote migration reported inactive; migration is now eligible for restart."
            : "Manual review submitted: remote migration reported inactive; execution remains unsupported for this route.",
    },
    createdAt: new Date().toISOString(),
  };
  getDb().transaction(() => {
    if (!markMigrationReviewed(migrationId)) {
      throw new MigrationRestartConflict(
        `Cannot confirm restart for migration in state "${getMigration(migrationId)?.state ?? "missing"}"`,
      );
    }
    const job = getGhesImportJobByMigrationId(migrationId);
    if (executable && job?.phase === "preparing" && !job.ghesImportId) {
      updateGhesImportJobCheckpoint(job.id, "failed", {
        failureReason: job.failureReason ?? undefined,
      });
    }
    event.id = insertEvent(event);
  })();
  broadcastMigrationEvent(migrationId, event);
  if (existing.targetPlatform === "ghes") drainQueue();
  return getMigration(migrationId) as Migration;
}

function admitGhesBatch(
  batchId: string,
  plan: ReturnType<typeof planGhesImports>,
  items: ReturnType<typeof normalizedBatchRequests>,
  actor?: string | null,
  validate?: (batchId: string) => void,
  roles?: RoleSnapshot,
) {
  const standalone = getDb()
    .transaction(() => {
      validate?.(batchId);
      const insertQueued = (input: CreateMigrationRequest) => {
        const job = admittedMigration(input, batchId);
        const { migration } = job;
        migration.state = "queued";
        if (plan && !authorizeGroupedMember(migration))
          throw new TypeError("Shared import member is no longer authorized");
        insertMigration(migration, !!plan, roles?.(migration));
        recordGhesQueueHold(migration);
        if (input.noSslVerify) auditSourceTlsOverride(migration, "start", "admitted", actor);
        return job;
      };
      if (!plan) return items.map(insertQueued);
      const groups = plan.imports.map((group) =>
        group.repositories.map(({ sourceRepo, targetRepo, sizeBytes }) => {
          const { migration } = insertQueued({ ...items[0]!, sourceRepo, targetRepo });
          updateMigrationSourceSize(migration.id, Math.ceil(sizeBytes / 1024));
          return migration.id;
        }),
      );
      saveGroupedImportPlan(batchId, groups);
      return [];
    })
    .immediate();
  // A standalone member can claim capacity only after every member has committed.
  for (const { migration, request } of standalone)
    activeMigrationRuns.enqueue(migration.id, request);
  drainQueue();
}

export function startBatch(
  request: BatchMigrationRequest,
  requestedBatchId?: string,
  actorUserId?: string | null,
  resultAdmission?: {
    validate(batchId: string): void;
    readSize: NonNullable<Parameters<typeof planGhesImports>[1]>;
    reviewedGroups?: NonNullable<Parameters<typeof planGhesImports>[2]>;
  },
  roles?: RoleSnapshot,
): BatchSummary {
  requireAdmission();
  if (!request.targetProfileId?.trim()) throw new TypeError("Choose a destination for this batch.");
  const { target, sourceApiUrl } = requireStartRoute(request);
  const scopeError = validateCredentialScope(request);
  if (scopeError) throw new TypeError(scopeError);
  const batchId = requestedBatchId ?? Bun.randomUUIDv7();
  if (
    request.profileRunId &&
    getMigrationExecutor(request.sourceProvider ?? "github", target.platform, sourceApiUrl) !==
      "bitbucket-server-ghes"
  )
    request = { ...request, profileRunId: undefined };
  const items = normalizedBatchRequests(request, getBatchItemKeys(batchId));
  const plan =
    request.groupRepositories !== false &&
    items.length &&
    planGhesImports(
      {
        ...request,
        sourceProvider: request.sourceProvider ?? "github",
        sourceApiUrl,
        targetPlatform: target.platform,
        items,
      },
      resultAdmission?.readSize,
      resultAdmission?.reviewedGroups,
    );
  if (plan || resultAdmission)
    admitGhesBatch(batchId, plan || null, items, actorUserId, resultAdmission?.validate, roles);
  else
    for (const item of items) start(item, batchId, actorUserId, request.groupRepositories, roles);
  const summary = getBatchSummary(batchId);
  if (!summary) throw new Error("Batch contains no migrations");
  return summary;
}

export class BatchCancellationConflict extends Error {}

export function cancelBatch(batchId: string): number {
  let count = 0;
  for (const migration of getBatchMigrations(batchId, "cancel", (id) => {
    throw new BatchCancellationConflict(
      `Batch cancellation stopped: stored migration ${id} is unreadable`,
    );
  })) {
    count += cancelMembers(migration.id);
  }
  return count;
}

export function restartBatch(
  batchId: string,
  credentials: RestartMigrationRequest,
  validate?: (request: CreateMigrationRequest) => string | null,
  actorUserId?: string | null,
) {
  for (const provider of getRestartableBatchSourceProviderValues(batchId)) {
    if (!getSourceProviderAdapter(provider as Migration["sourceProvider"])) {
      throw new TypeError(`Migration restart is unavailable for source provider '${provider}'`);
    }
  }
  const visited = new Set<string>();
  const results = { restarted: 0, errors: [] as Array<{ id: string; error: string }> };
  for (const migration of getBatchMigrations(batchId, "restart", (id) => {
    results.errors.push({ id, error: "Stored migration data is unreadable" });
  })) {
    if (visited.has(migration.id)) continue;
    try {
      const group = groupedImportMembers(migration.id);
      if (group.length) {
        for (const id of group) visited.add(id);
        results.restarted += restartGroup(migration.id, credentials, false);
        continue;
      }
      const authError = validate?.(restartRequest(migration, credentials));
      if (authError) {
        results.errors.push({ id: migration.id, error: authError });
        continue;
      }
      restart(migration.id, credentials, actorUserId);
      results.restarted += 1;
    } catch (error) {
      results.errors.push({
        id: migration.id,
        error:
          error instanceof MigrationRestartConflict || error instanceof VisibilityError
            ? error.message
            : safeErrorReason(error, "Migration restart failed"),
      });
    }
  }
  return results;
}

export function getBatchPaginated(
  batchId: string,
  params: PaginationParams,
): { summary: BatchListItem; migrations: PaginatedResult<Migration> } | null {
  const summary = getBatchListItem(batchId);
  return summary ? { summary, migrations: getBatchMigrationsPaginated(batchId, params) } : null;
}
export function recoverOrphans(): void {
  recoverMigrationRuns({ launchRecoveredPipeline, drainQueue });
}
