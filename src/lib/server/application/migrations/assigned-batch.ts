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
import type { DryRunMappingEvidence } from "$lib/server/migrate/database/dry-run-results";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { enqueueOwnedBatch } from "$lib/server/migrate/manager";
import {
  profiledExportBytes,
  selectedRepositoryIdentities,
} from "$lib/server/profile/database/inventories";
import { mappingParts } from "$lib/source/mapping-key";
import { getServerSourceProviderAdapter } from "../adapters/source-providers";
import * as reviews from "./assigned-review";
import { profileDecisions } from "./profile-decisions";

const assignedSelection = z.strictObject({
  projects: z
    .array(ownBatchSelection.omit({ groupRepositories: true, holdForVerification: true }))
    .min(1)
    .max(MAX_PROFILE_PLAN_REPOS),
  groupRepositories: z.boolean().optional(),
  holdForVerification: z.boolean().optional(),
});
const launchInput = assignedSelection.extend({ reviewId: z.uuid().optional() });
const previewInput = launchInput.extend({
  review: z.literal(true).optional(),
  person: reviews.personAction.optional(),
});
type Projects = z.infer<typeof assignedSelection>["projects"];

function assignedScope(userId: string, projects: Projects, holdForVerification?: boolean) {
  const requests = resolveAssignedRepositories(userId, projects);
  const { sourceProvider, sourceApiUrl, targetProfileId, targetOrg } = requests[0]!;
  const items = requests.map(({ sourceRepo, targetRepo }) => ({ sourceRepo, targetRepo }));
  const body = {
    sourceProvider,
    sourceApiUrl,
    targetProfileId,
    targetOrg,
    items,
    holdForVerification,
  };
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
    binding: JSON.stringify([
      requests,
      target.platform,
      target.apiUrl,
      holdForVerification ?? false,
    ]),
  };
}

function assignedDecisions(policy: Awaited<ReturnType<typeof profileDecisions>>) {
  if (!policy) return;
  const { complete, message, lookupUnavailable, left, manual } = policy.decisions;
  return {
    complete,
    message,
    coverage: policy.coverage,
    shareAccess: policy.decisions.shareAccess,
    lookupUnavailable,
    manual,
    left: left && { mode: left.mode, heading: left.heading },
  };
}

function selectionDenied(input: Record<string, unknown>, message: string) {
  const error = input.reviewId ? "Review mappings again." : message;
  return operationResult({ error }, { status: 403 });
}

type ResultContext = { id: string; validate(): void; mappingEvidence?: DryRunMappingEvidence };

async function verifyArchivePerson(
  archive: DryRunMappingEvidence | undefined,
  body: ReturnType<typeof assignedScope>["body"],
  key: string,
  revalidate: () => void,
) {
  if (!archive) return;
  const identity = mappingParts(key);
  const active = getServerSourceProviderAdapter(body.sourceProvider).activeArchivePerson;
  if (
    !identity ||
    identity.api !== new URL(body.sourceApiUrl).href ||
    !(await active?.(body.sourceApiUrl, identity.name))
  )
    throw new Error("Source account unavailable");
  revalidate();
}

export async function assignedPreview(
  userId: string,
  input: Record<string, unknown>,
  checkTarget: typeof targetAdministrationError,
  result?: ResultContext,
) {
  const denied = () =>
    selectionDenied(input, "Operator preview is unavailable for this selection.");
  const parsed = previewInput.safeParse(input);
  if (!parsed.success) return denied();
  const { groupRepositories, review, person, reviewId } = parsed.data;
  try {
    const { scope, revalidate, approvals, saved, digest } = checkedSelection(
      userId,
      parsed.data,
      result,
    );
    const { body, targetPlatform, runs, readSize } = scope;
    if (await checkTarget(body)) return denied();
    revalidate();
    if (person) {
      await verifyArchivePerson(result?.mappingEvidence, body, person.sourceIdentity, revalidate);
      return operationResult(
        await reviews.reviewPerson(userId, saved!, person, scope.target, revalidate),
      );
    }
    const policy = await profileDecisions(
      body,
      runs,
      { revalidate, approvals },
      result?.mappingEvidence,
    );
    revalidate();
    if (review && !policy) return denied();
    const decisions = assignedDecisions(policy);
    const plan =
      !result && groupRepositories !== false && !decisions?.message
        ? planGhesImports({ ...body, targetPlatform }, readSize)
        : null;
    return operationResult({
      ...((review || reviewId) &&
        policy && {
          reviewId: reviews.openReview(digest, policy.people, reviewId),
          people: policy.people,
        }),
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

export function checkedSelection(
  userId: string,
  input: z.infer<typeof previewInput>,
  result?: ResultContext,
) {
  const { projects, groupRepositories, reviewId, person, review } = input;
  if (review && reviewId) throw new Error("Invalid review");
  function current() {
    result?.validate();
    const scope = assignedScope(userId, projects, input.holdForVerification);
    const { target, body, runs } = scope;
    const policy = target.platform === "ghes" && [
      peopleWhoLeftPolicy(target),
      selectedRepositoryIdentities(body.sourceProvider, body.sourceApiUrl, [...runs.keys()], runs),
    ];
    const { saved, digest } = reviews.boundReview(
      JSON.stringify([
        result?.id,
        result?.mappingEvidence,
        userId,
        projects,
        scope.binding,
        groupRepositories !== false,
        policy,
      ]),
      reviewId,
      person,
    );
    const mappings = policy
      ? listIdentityMappings(target.apiUrl, body.targetOrg, new URL(body.sourceApiUrl).origin)
      : [];
    if (
      person &&
      mappings.some(
        (m) =>
          m.sourceIdentity === person.sourceIdentity &&
          m.sourceKind === `ghe-migrator:${body.sourceProvider}` &&
          m.status === "approved",
      )
    )
      throw new Error("Already approved");
    const approvals = new Map(saved?.approvals);
    const binding = JSON.stringify([digest, targetVisibility(target), mappings, [...approvals]]);
    return { scope, binding, approvals, saved, digest };
  }
  const initial = current();
  return {
    ...initial,
    revalidate() {
      if (current().binding !== initial.binding) throw new Error("Selection changed");
    },
  };
}

async function verifyLaunchPolicy(
  scope: ReturnType<typeof assignedScope>,
  approvals: Map<string, string>,
  revalidate: () => void,
  archive?: DryRunMappingEvidence,
) {
  const { body, runs, target } = scope;
  const policy = await profileDecisions(body, runs, { revalidate, approvals }, archive);
  revalidate();
  if (policy?.assignedPeople) {
    for (const [key] of policy.assignedPeople)
      await verifyArchivePerson(archive, body, key, revalidate);
    await reviews.verifyAssignedPeople(target, policy.assignedPeople, revalidate);
    revalidate();
  }
  return policy;
}

export async function assignedLaunch(
  userId: string,
  input: Record<string, unknown>,
  checkTarget: typeof targetAdministrationError,
  result?: ResultContext,
) {
  const denied = () => selectionDenied(input, "Migration unavailable for this selection.");
  const parsed = launchInput.safeParse(input);
  if (!parsed.success) return denied();
  const { groupRepositories, reviewId } = parsed.data;
  try {
    const { scope, revalidate, approvals } = checkedSelection(userId, parsed.data, result);
    if (await checkTarget(scope.body)) return denied();
    revalidate();
    const policy = await verifyLaunchPolicy(scope, approvals, revalidate, result?.mappingEvidence);
    if (policy?.decisions.message) {
      return operationResult({ error: policy.decisions.message }, { status: 409 });
    }
    const requests = scope.requests.map((request) => ({
      ...request,
      holdForVerification: scope.body.holdForVerification,
      policyPeople: policy?.policyPeople,
      assignedPeople: policy?.assignedPeople,
    }));
    const batch = enqueueOwnedBatch(
      userId,
      requests,
      groupRepositories !== false,
      {
        readSize: scope.readSize,
        reviewedGroups: result?.mappingEvidence?.map(({ repositories }) => repositories),
        admit(batchId) {
          revalidate();
          recordAuditEvent({
            actorUserId: userId,
            action: "operator.batch.submitted",
            resourceType: "batch",
            resourceId: batchId,
          });
        },
      },
      policy?.roleSnapshot,
    );
    reviews.consumeReview(reviewId);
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
  const scope = assignedScope(userId, selection.projects, selection.holdForVerification);
  return {
    ...scope,
    body: { ...scope.body, groupRepositories: selection.groupRepositories },
    selection,
  };
}
