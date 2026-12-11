import { z } from "zod";
import { MAX_PROFILE_PLAN_REPOS } from "$lib/profile/migration-plan";
import { checkMigrationAdmission } from "$lib/server/application/migration-policy";
import { operationResult } from "$lib/server/application/operation-result";
import {
  ownBatchSelection,
  resolveAssignedRepositories,
} from "$lib/server/application/self-service/jobs";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { isKnownFailure } from "$lib/server/core/known-failure";
import { peopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import type { targetAdministrationError } from "$lib/server/core/target-organizations";
import { targetVisibility } from "$lib/server/core/target-visibility";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { enqueueOwnedBatch } from "$lib/server/migrate/manager";
import {
  profiledExportBytes,
  selectedRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { profileDecisions } from "./profile-decisions";

const assignedSelection = z.strictObject({
  projects: z
    .array(ownBatchSelection.omit({ groupRepositories: true }))
    .min(1)
    .max(MAX_PROFILE_PLAN_REPOS),
  groupRepositories: z.boolean().optional(),
});
type Projects = z.infer<typeof assignedSelection>["projects"];

function assignedScope(userId: string, projects: Projects) {
  const requests = resolveAssignedRepositories(userId, projects);
  const { sourceProvider, sourceApiUrl, targetProfileId, targetOrg } = requests[0]!;
  const items = requests.map(({ sourceRepo, targetRepo }) => ({ sourceRepo, targetRepo }));
  const body = { sourceProvider, sourceApiUrl, targetProfileId, targetOrg, items };
  if (!checkMigrationAdmission(body).admitted) throw new Error("Selection unavailable");
  const target = requireMigrationTargetProfile(targetProfileId);
  const runs = new Map(requests.map((r) => [r.sourceRepo, r.profileRunId]));
  return {
    requests,
    target,
    body,
    targetPlatform: target.platform,
    runs,
    readSize: (provider: typeof sourceProvider, api: string, path: string) => {
      const run = runs.get(path);
      return run ? profiledExportBytes(provider, api, path, run) : null;
    },
    // Include the configured destination and each completed snapshot in the recheck.
    binding: JSON.stringify([requests, target.platform, target.apiUrl]),
  };
}

function assignedDecisions(policy: Awaited<ReturnType<typeof profileDecisions>>) {
  if (!policy) return;
  const { complete, message, lookupUnavailable, left, manual } = policy.decisions;
  return {
    complete,
    message,
    coverage: policy.coverage,
    lookupUnavailable,
    manual,
    left: left && { mode: left.mode, heading: left.heading },
  };
}

export async function assignedPreview(
  userId: string,
  input: Record<string, unknown>,
  checkTarget: typeof targetAdministrationError,
) {
  const denied = () =>
    operationResult(
      { error: "Operator preview is unavailable for this selection." },
      { status: 403 },
    );
  const parsed = assignedSelection.safeParse(input);
  if (!parsed.success) return denied();
  const { projects, groupRepositories } = parsed.data;
  try {
    const { body, targetPlatform, runs, binding, readSize } = assignedScope(userId, projects);
    const stillAssigned = () => assignedScope(userId, projects).binding === binding;
    if ((await checkTarget(body)) || !stillAssigned()) return denied();
    const decisions = assignedDecisions(await profileDecisions(body, runs));
    if (!stillAssigned()) return denied();
    const plan =
      groupRepositories !== false && !decisions?.message
        ? planGhesImports({ ...body, targetPlatform }, readSize)
        : null;
    return operationResult({
      repositoryCount: body.items.length,
      decisions,
      imports:
        plan?.imports.map((entry) => ({ ...entry, oversized: entry.sizeBytes > MAX_BYTES })) ?? [],
    });
  } catch (error) {
    if (isKnownFailure(error) && error.code === "export-preflight")
      return operationResult(
        { error: "A selected repository has no profiled export size." },
        { status: 400 },
      );
    return denied();
  }
}

function launchBinding(scope: ReturnType<typeof assignedScope>) {
  const { target, body, runs } = scope;
  const policy = target.platform === "ghes" && [
    peopleWhoLeftPolicy(target),
    listIdentityMappings(target.apiUrl, body.targetOrg, new URL(body.sourceApiUrl).origin),
    selectedRepositoryIdentities(body.sourceProvider, body.sourceApiUrl, [...runs.keys()], runs),
  ];
  return JSON.stringify([scope.binding, targetVisibility(target), policy]);
}

export async function assignedLaunch(
  userId: string,
  input: Record<string, unknown>,
  checkTarget: typeof targetAdministrationError,
  validateResult?: () => void,
) {
  const denied = () =>
    operationResult({ error: "Migration unavailable for this selection." }, { status: 403 });
  const parsed = assignedSelection.safeParse(input);
  if (!parsed.success) return denied();
  const { projects, groupRepositories } = parsed.data;
  try {
    const scope = assignedScope(userId, projects);
    const binding = launchBinding(scope);
    const revalidate = () => {
      if (launchBinding(assignedScope(userId, projects)) !== binding)
        throw new Error("Selection changed");
    };
    if (await checkTarget(scope.body)) return denied();
    revalidate();
    const policy = await profileDecisions(scope.body, scope.runs);
    if (policy?.decisions.message) {
      revalidate();
      return operationResult({ error: policy.decisions.message }, { status: 409 });
    }
    const requests = scope.requests.map((request) => ({
      ...request,
      policyPeople: policy?.policyPeople,
    }));
    const batch = enqueueOwnedBatch(userId, requests, groupRepositories !== false, {
      readSize: scope.readSize,
      admit(batchId) {
        validateResult?.();
        revalidate();
        recordAuditEvent({
          actorUserId: userId,
          action: "operator.batch.submitted",
          resourceType: "batch",
          resourceId: batchId,
        });
      },
    });
    return operationResult({ id: batch.batchId }, { status: 201 });
  } catch (error) {
    if (isKnownFailure(error) && error.code === "export-preflight")
      return operationResult(
        { error: "A selected repository has no profiled export size." },
        { status: 400 },
      );
    return denied();
  }
}

export function assignedDryRunScope(userId: string, input: Record<string, unknown>) {
  const selection = assignedSelection.parse(input);
  const scope = assignedScope(userId, selection.projects);
  return {
    ...scope,
    body: { ...scope.body, groupRepositories: selection.groupRepositories },
    selection,
  };
}
