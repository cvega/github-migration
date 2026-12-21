import { z } from "zod";
import type { CreateMigrationRequest, Migration } from "$lib/migrate/types";
import { isCancellableMigrationState } from "$lib/migration-state";
import { MAX_PROFILE_PLAN_REPOS } from "$lib/profile/migration-plan";
import type { Visibility } from "$lib/repository-visibility";
import { checkMigrationAdmission } from "$lib/server/application/migration-policy";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { peopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  groupedImportMembers,
  hasAdmittedImportMembership,
  hasCheckedImportExport,
  hasFreshExportCheckpoint,
  isGroupedImportMember,
  ownedImportDigest,
  savedReviewStatus,
} from "$lib/server/migrate/database/grouped-imports";
import {
  getMigration,
  getOwnedMigration,
  hasContradictoryRouteEvidence,
  hasSavedRemoteWork,
  hasUnresolvedRemoteWork,
  type RoleSnapshot,
  requiresManualImportReview,
} from "$lib/server/migrate/database/migrations";
import { setArchiveScope } from "$lib/server/migrate/ghes/archive-approvals";
import {
  cancel,
  drainQueue,
  enqueueOwnedBatch,
  restart,
  restartGroup,
  setOwnedDispatchPolicy,
} from "$lib/server/migrate/manager";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { requeueGroupedMapping } from "$lib/server/migrate/runs/queue";
import { resolveSavedDestination } from "$lib/server/migrate/saved-destination";
import { restartValidationInput } from "$lib/server/migrate/validate";
import { profileSelectionError } from "$lib/server/profile/selection";
import { groupedImportProvider } from "$lib/source-provider";
import { selectedPeople } from "../identity-mappings/classify-people";
import { type Grant, grantsForSource, listGrants } from "./grants";
import { currentRun, lookupCurrentRepository } from "./inventory";

const denied = () => new Error("Operator migration is not available");

export function ownedExecutionGrant(userId: string, job: Migration) {
  if (job.ownerUserId !== userId) return null;
  const grant = grantsForSource(userId, job.sourceProvider, job.sourceApiUrl, job.sourceOrg).find(
    (g) => g.targetProfileId === job.targetProfileId && g.targetOrg === job.targetOrg,
  );
  const target = getMigrationTargetProfile(job.targetProfileId);
  if (
    !grant ||
    !target ||
    target.apiUrl !== job.targetApiUrl ||
    target.platform !== job.targetPlatform ||
    job.sourceRepo !== job.targetRepo
  )
    return null;
  return lookupCurrentRepository(grant, job.sourceRepo)?.path ===
    `${job.sourceOrg}/${job.sourceRepo}`
    ? grant
    : null;
}

function requestFor(grant: Grant, repo: string) {
  return {
    sourceProvider: grant.sourceProvider,
    sourceApiUrl: grant.sourceApiUrl,
    sourceRepo: `${grant.namespace}/${repo}`,
    targetProfileId: grant.targetProfileId,
    targetOrg: grant.targetOrg,
    targetRepo: repo,
  };
}

export function configureOperatorJobPolicy(): void {
  setArchiveScope(archiveScope);
  setOwnedDispatchPolicy(
    (job) => {
      const grant = job.ownerUserId ? ownedExecutionGrant(job.ownerUserId, job) : null;
      if (!grant?.canMigrate) throw denied();
      const request = requestFor(grant, job.sourceRepo);
      if (!checkMigrationAdmission(request).admitted) throw denied();
      return request;
    },
    {
      allowsImport: allowsOwnedRestart,
      allowsMember: admitsRestartMember,
      allowsReview: (members) => authorizedReviewStatus(members) === "ready",
    },
  );
}

export function ownJobActions(userId: string, id: string) {
  const job = getOwnedMigration(userId, id);
  const grant = job && ownedExecutionGrant(userId, job);
  if (!job || !grant || isGroupedImportMember(id)) return { canRestart: false, canCancel: false };
  return {
    canRestart:
      grant.canMigrate &&
      (job.state === "failed" || job.state === "cancelled") &&
      !requiresManualImportReview(job.id) &&
      checkMigrationAdmission(requestFor(grant, job.sourceRepo)).admitted,
    canCancel: grant.canMigrate && isCancellableMigrationState(job.state),
  };
}

export const ownBatchSelection = z.strictObject({
  grantId: z.string(),
  repos: z
    .array(
      z
        .string()
        .regex(/^[a-zA-Z0-9._-]{1,100}$/)
        .refine((name) => name !== "." && name !== ".."),
    )
    .min(1)
    .max(MAX_PROFILE_PLAN_REPOS),
  groupRepositories: z.boolean().optional(),
  holdForVerification: z.boolean().optional(),
});

type ProjectSelection = z.infer<typeof ownBatchSelection>;

function sameBatchRoute(first: Grant, next: Grant) {
  return (
    first.sourceProvider === next.sourceProvider &&
    first.sourceApiUrl === next.sourceApiUrl &&
    first.targetProfileId === next.targetProfileId &&
    first.targetOrg === next.targetOrg
  );
}

function projectRequests(grant: Grant, repos: string[]) {
  const snapshot = currentRun(grant);
  if (!snapshot) throw denied();
  const requests = repos.map((repo) => ({ ...requestFor(grant, repo), profileRunId: snapshot.id }));
  if (
    profileSelectionError(
      { id: snapshot.id, sourceProvider: grant.sourceProvider },
      requests.map((request) => request.sourceRepo),
    )
  )
    throw denied();
  return requests;
}

export function resolveAssignedRepositories(userId: string, projects: ProjectSelection[]) {
  const selections = z
    .array(ownBatchSelection)
    .min(1)
    .max(MAX_PROFILE_PLAN_REPOS)
    .safeParse(projects);
  if (
    !selections.success ||
    selections.data.reduce((n, group) => n + group.repos.length, 0) > MAX_PROFILE_PLAN_REPOS
  )
    throw denied();
  const grants = new Map(listGrants(userId).map((g) => [g.id, g]));
  let first: Grant | undefined;
  const targets = new Set<string>();
  return selections.data.flatMap(({ grantId, repos }) => {
    const grant = grants.get(grantId);
    if (!grant?.canMigrate || (first && !sameBatchRoute(first, grant))) throw denied();
    first ??= grant;
    for (const repo of repos) {
      if (targets.has(repo.toLowerCase())) throw denied();
      targets.add(repo.toLowerCase());
    }
    return projectRequests(grant, repos);
  });
}

export function submitOwnBatch(
  userId: string,
  selection: ProjectSelection,
  policyPeople?: CreateMigrationRequest["policyPeople"],
  roles?: RoleSnapshot,
) {
  const requests = resolveAssignedRepositories(userId, [selection]).map((request) => ({
    ...request,
    policyPeople,
    holdForVerification: selection.holdForVerification,
  }));
  const batch = enqueueOwnedBatch(userId, requests, selection.groupRepositories, undefined, roles);
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.batch.submitted",
    resourceType: "batch",
    resourceId: batch.batchId,
  });
  return batch;
}

export function hasOtherBatchOwner(owner: string, batchId: string): boolean {
  return !!getDb()
    .query("SELECT 1 FROM migrations WHERE batch_id=? AND owner_user_id IS NOT ? LIMIT 1")
    .get(batchId, owner);
}

export function ownsImport(owner: string, batchId: string, members: Migration[]): boolean {
  const leader = members[0];
  // A scoped import has every admitted slot, including position zero for its card.
  return (
    !!leader &&
    members.every((m) => m.batchId === batchId && ownedExecutionGrant(owner, m)?.canMigrate) &&
    hasAdmittedImportMembership(members) &&
    !!getDb()
      .query(`SELECT 1 FROM migration_batch_items WHERE batch_id=? AND import_number=(
      SELECT import_number FROM migration_batch_items WHERE migration_id=?)
      AND import_position IS NOT NULL GROUP BY import_number HAVING count(*)=? AND min(import_position)=0 AND max(import_position)=?-1`)
      .get(batchId, leader.id, members.length, members.length)
  );
}

export function hasConsistentImportState(members: Migration[]): boolean {
  return members.every(
    (m, index) =>
      m.state === members[0]?.state &&
      !hasContradictoryRouteEvidence(m.id) &&
      (index === 0 || !hasSavedRemoteWork(m.id)),
  );
}

function mayCancelMembers(owner: string, members: Migration[], grouped: boolean) {
  const first = members[0];
  if (!first) return false;
  if (!grouped)
    return (
      !!ownedExecutionGrant(owner, first)?.canMigrate && isCancellableMigrationState(first.state)
    );
  return (
    !!first.batchId &&
    !hasOtherBatchOwner(owner, first.batchId) &&
    ownsImport(owner, first.batchId, members) &&
    hasConsistentImportState(members)
  );
}

export function cancelOwnJob(userId: string, id: string): boolean {
  if (!cancel(id, (members, grouped) => mayCancelMembers(userId, members, grouped))) return false;
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.migration.cancelled",
    resourceType: "migration",
    resourceId: id,
  });
  return true;
}

function admitsRestartMember(member: Migration) {
  return (
    resolveSavedDestination(member).cause === null &&
    checkMigrationAdmission(restartValidationInput(member, {})).admitted
  );
}

function authorizedReviewStatus(members: Migration[]) {
  const first = members[0];
  const owner = first?.ownerUserId;
  return owner &&
    first?.batchId &&
    !hasOtherBatchOwner(owner, first.batchId) &&
    ownsImport(owner, first.batchId, members) &&
    hasConsistentImportState(members) &&
    members.every(admitsRestartMember)
    ? savedReviewStatus(first)
    : null;
}

export function ownedContinuationStatus(members: Migration[]) {
  return !activeMigrationRuns.retiring &&
    members.every(
      (m) => m.state === "reconciliation_required" && !activeMigrationRuns.hasClaim(m.id),
    )
    ? authorizedReviewStatus(members)
    : null;
}

export function recordOperatorContinuation(owner: string, id: string) {
  recordAuditEvent({
    actorUserId: owner,
    action: "operator.migration.continued",
    resourceType: "migration",
    resourceId: id,
  });
}

export function continueOwnedImport(owner: string, batchId: string, leader: string) {
  const queued = getDb()
    .transaction(() => {
      const members = groupedImportMembers(leader).map(getMigration);
      const first = members[0];
      if (
        first?.id !== leader ||
        first.batchId !== batchId ||
        first.ownerUserId !== owner ||
        !members.every((m): m is Migration => !!m) ||
        ownedContinuationStatus(members) !== "ready"
      )
        return false;
      if (!requeueGroupedMapping(leader, admitsRestartMember)) return false;
      recordOperatorContinuation(owner, leader);
      return true;
    })
    .immediate();
  if (queued) drainQueue();
  return queued;
}

export function canRestartOwnedImport(members: Migration[]) {
  const leader = members[0];
  return (
    !!leader &&
    !activeMigrationRuns.retiring &&
    (leader.state === "failed" || leader.state === "cancelled") &&
    hasConsistentImportState(members) &&
    (!hasUnresolvedRemoteWork(leader.id) ||
      hasFreshExportCheckpoint(leader.id) ||
      hasCheckedImportExport(leader.id)) &&
    members.every(
      (m) =>
        !activeMigrationRuns.hasClaim(m.id) &&
        admitsRestartMember(m) &&
        (m === leader || !hasUnresolvedRemoteWork(m.id)),
    )
  );
}

function allowsOwnedRestart(members: Migration[], owner = members[0]?.ownerUserId) {
  const batchId = members[0]?.batchId;
  return (
    !!owner &&
    !!batchId &&
    !hasOtherBatchOwner(owner, batchId) &&
    ownsImport(owner, batchId, members) &&
    canRestartOwnedImport(members)
  );
}

export function restartOwnJob(
  userId: string,
  id: string,
  targetRepoVisibility?: Visibility,
  withoutMissing = false,
) {
  if (isGroupedImportMember(id)) {
    restartGroup(id, { targetRepoVisibility }, withoutMissing, userId);
  } else {
    if (withoutMissing) throw denied();
    if (!ownJobActions(userId, id).canRestart) throw denied();
    restart(id, { targetRepoVisibility });
  }
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.migration.restarted",
    resourceType: "migration",
    resourceId: id,
  });
}

function archiveScope(leader: Migration) {
  const { id, batchId, ownerUserId: owner, sourceApiUrl: apiUrl } = leader;
  const provider = groupedImportProvider(leader.sourceProvider, leader.targetPlatform, apiUrl);
  if (!provider || !owner || !batchId || hasOtherBatchOwner(owner, batchId)) return;
  const grouped = isGroupedImportMember(id);
  const members = (grouped ? groupedImportMembers(id) : [id]).map(getMigration);
  if (
    members[0]?.id !== id ||
    !members.every((m): m is Migration => !!m) ||
    (grouped && !ownsImport(owner, batchId, members)) ||
    (leader.state === "reconciliation_required" &&
      members.some((m) => activeMigrationRuns.hasClaim(m.id))) ||
    !hasConsistentImportState(members) ||
    !members.every(admitsRestartMember)
  )
    return;
  const grants = members.map((m) => ownedExecutionGrant(owner, m));
  if (grants.some((g) => !g?.canMigrate)) return;
  const repositories = members.map((m) => `${m.sourceOrg}/${m.sourceRepo}`);
  const runs = new Map(repositories.map((path, i) => [path, currentRun(grants[i]!)!.id]));
  const selected = selectedPeople({ provider, apiUrl }, new Set(repositories), runs, true);
  const active = activePeople(selected);
  const policy = peopleWhoLeftPolicy({ id: leader.targetProfileId, apiUrl: leader.targetApiUrl });
  const binding = JSON.stringify([grants.map((g) => g!.id), policy]);
  return { membership: ownedImportDigest(members), repositories, active, binding };
}

function activePeople({ records, status }: ReturnType<typeof selectedPeople>) {
  const active = new Set<string>();
  if (status === "exact")
    for (const [key, person] of records) if (person.sourceState === "active") active.add(key);
  return active;
}
