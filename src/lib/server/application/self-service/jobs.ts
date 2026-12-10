import { z } from "zod";
import type { CreateMigrationRequest, Migration } from "$lib/migrate/types";
import { isCancellableMigrationState } from "$lib/migration-state";
import { MAX_PROFILE_PLAN_REPOS } from "$lib/profile/migration-plan";
import type { Visibility } from "$lib/repository-visibility";
import { checkMigrationAdmission } from "$lib/server/application/migration-policy";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import { isGroupedImportMember } from "$lib/server/migrate/database/grouped-imports";
import {
  getOwnedMigration,
  requiresManualImportReview,
} from "$lib/server/migrate/database/migrations";
import {
  cancel,
  enqueueOwnedBatch,
  restart,
  setOwnedDispatchPolicy,
} from "$lib/server/migrate/manager";
import { type Grant, grantsForSource, listGrants } from "./grants";
import { lookupCurrentRepository } from "./inventory";

const denied = () => new Error("Operator migration is not available");

export function ownedExecutionGrant(userId: string, job: Migration): Grant | null {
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

function requestFor(grant: Grant, repo: string): CreateMigrationRequest {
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
  setOwnedDispatchPolicy((job) => {
    const grant = job.ownerUserId ? ownedExecutionGrant(job.ownerUserId, job) : null;
    if (!grant?.canMigrate) throw denied();
    const request = requestFor(grant, job.sourceRepo);
    if (!checkMigrationAdmission(request).admitted) throw denied();
    return request;
  });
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
});

export function submitOwnBatch(
  userId: string,
  selection: z.infer<typeof ownBatchSelection>,
  policyPeople?: CreateMigrationRequest["policyPeople"],
) {
  if (!ownBatchSelection.safeParse(selection).success) throw denied();
  const grant = listGrants(userId).find((g) => g.id === selection.grantId);
  if (!grant?.canMigrate) throw denied();
  const targets = new Set<string>();
  const requests = selection.repos.map((repo) => {
    // Match exactly; do not normalize user input into an authorized name.
    if (targets.has(repo.toLowerCase())) throw denied();
    targets.add(repo.toLowerCase());
    return { ...requestFor(grant, repo), policyPeople };
  });
  const batch = enqueueOwnedBatch(userId, requests);
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.batch.submitted",
    resourceType: "batch",
    resourceId: batch.batchId,
  });
  return batch;
}

export function cancelOwnJob(userId: string, id: string): boolean {
  if (!ownJobActions(userId, id).canCancel || !cancel(id)) return false;
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.migration.cancelled",
    resourceType: "migration",
    resourceId: id,
  });
  return true;
}

export function restartOwnJob(userId: string, id: string, targetRepoVisibility?: Visibility) {
  if (!ownJobActions(userId, id).canRestart) throw denied();
  restart(id, { targetRepoVisibility });
  recordAuditEvent({
    actorUserId: userId,
    action: "operator.migration.restarted",
    resourceType: "migration",
    resourceId: id,
  });
}
