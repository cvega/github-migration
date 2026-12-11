import type { BatchImportPreview } from "$lib/migrate/batch-import-preview";
import { type BatchMigrationRequest, parsePaginationParams } from "$lib/migrate/types";
import { validateAuthAvailable } from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { isKnownFailure } from "$lib/server/core/known-failure";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { targetListError } from "$lib/server/core/target-list";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import { admittedVisibility, VisibilityError } from "$lib/server/core/target-visibility";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { normalizedBatchRequests } from "$lib/server/migrate/batch-requests";
import { listBatchItemsPaginated } from "$lib/server/migrate/database/batches";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { startBatch } from "$lib/server/migrate/manager";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { batchMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { findMissingProfileProjectPaths } from "$lib/server/profile/database/repos";
import { findRepositoriesAwaitingAnalysis } from "$lib/server/profile/database/repository-analysis-runs";
import { getProfileRun } from "$lib/server/profile/database/runs";
import { profileSelectionError } from "$lib/server/profile/selection";
import { supportsGroupedImports } from "$lib/source-provider";
import { type OperationResult, operationResult } from "../operation-result";
import { assignedDryRunScope, assignedLaunch, assignedPreview } from "./assigned-batch";
import { repositoryReadiness } from "./dry-run";
import { profileDecisions } from "./profile-decisions";

const defaults = {
  findMissingProfileProjectPaths,
  findRepositoriesAwaitingAnalysis,
  getProfileRun,
  targetAdministrationError,
};
let dependencies = { ...defaults };
export function __setBatchRouteDependenciesForTests(
  overrides: Partial<typeof defaults>,
): () => void {
  dependencies = { ...defaults, ...overrides };
  return () => {
    dependencies = { ...defaults };
  };
}

function batchAdmissionError(error: unknown) {
  if (
    error instanceof VisibilityError ||
    (isKnownFailure(error) && error.code === "export-preflight")
  )
    return error.message;
  return null;
}

function batchRejection(error: string, status = 400) {
  return { failure: operationResult({ error }, { status }) };
}

function parseBatch(
  input: Record<string, unknown>,
): { body: BatchMigrationRequest } | { failure: OperationResult<{ error: string }> } {
  const validated = validateBody(batchMigrationSchema, input);
  if (!validated.ok) return batchRejection(validated.error);
  let body = validated.value;
  if (body.profileRunId) {
    const run = dependencies.getProfileRun(body.profileRunId);
    if (run?.state !== "completed") return batchRejection("Profile run is not completed");
    if (body.sourceProvider && body.sourceProvider !== run.sourceProvider)
      return batchRejection("Batch provider does not match the profile run");
    if (body.sourceApiUrl && body.sourceApiUrl !== run.sourceApiUrl)
      return batchRejection("Batch source API URL does not match the profile run");
    const sourceRepos = body.items?.map((item) => item.sourceRepo) ?? body.repos ?? [];
    const error = profileSelectionError(run, sourceRepos, dependencies);
    if (error) return batchRejection(error);
    body = { ...body, sourceProvider: run.sourceProvider, sourceApiUrl: run.sourceApiUrl };
  }
  const authError = validateAuthAvailable(body);
  if (authError) return batchRejection(authError);
  return { body };
}

async function prepareBatch(input: Record<string, unknown>) {
  const parsed = parseBatch(input);
  if ("failure" in parsed) return parsed;
  const { body } = parsed;
  const targetError = await dependencies.targetAdministrationError(body);
  if (targetError) return batchRejection(targetError, 403);
  return { body };
}

export function previewAssignedBatch(userId: string, input: Record<string, unknown>) {
  return assignedPreview(userId, input, dependencies.targetAdministrationError);
}

export async function previewBatch(input: Record<string, unknown>) {
  const prepared = await prepareBatch(input);
  if ("failure" in prepared) return prepared.failure;
  const { body } = prepared;
  const sourceProvider = body.sourceProvider ?? "github";
  const sourceApiUrl = resolveEffectiveSourceApiUrl(body);
  const { platform: targetPlatform } = requireMigrationTargetProfile(body.targetProfileId);
  if (!supportsGroupedImports(sourceProvider, targetPlatform, sourceApiUrl))
    return operationResult(
      { error: "Shared imports are unavailable for this migration path." },
      { status: 400 },
    );
  try {
    admittedVisibility(body.targetProfileId, body.targetRepoVisibility);
    const items = normalizedBatchRequests(body);
    const decisions = (await profileDecisions(body))?.decisions;
    const plan =
      !decisions?.message && body.groupRepositories !== false
        ? planGhesImports({ ...body, sourceProvider, sourceApiUrl, targetPlatform, items })
        : null;
    return operationResult<BatchImportPreview>({
      decisions,
      repositoryCount: items.length,
      imports:
        plan?.imports.map((entry) => ({ ...entry, oversized: entry.sizeBytes > MAX_BYTES })) ?? [],
    });
  } catch (error) {
    const reason = batchAdmissionError(error);
    if (reason) return operationResult({ error: reason }, { status: 400 });
    throw error;
  }
}

export async function submitBatch(locals: App.Locals, input: Record<string, unknown>) {
  if (locals?.user?.role === "operator")
    return assignedLaunch(locals.user.id, input, dependencies.targetAdministrationError);
  const prepared = await prepareBatch(input);
  if ("failure" in prepared) return prepared.failure;
  const { body } = prepared;
  try {
    const policy = await profileDecisions(body);
    const blocked = policy?.decisions.message;
    if (blocked) return operationResult({ error: blocked }, { status: 409 });
    const batch = startBatch(
      { ...body, policyPeople: policy?.policyPeople },
      undefined,
      locals?.user?.id ?? null,
    );
    recordOperatorAuditEvent(locals, {
      action: "batch.started",
      resourceType: "batch",
      resourceId: batch.id,
    });
    return operationResult(batch, { status: 201 });
  } catch (error) {
    const reason = batchAdmissionError(error);
    if (reason) return operationResult({ error: reason }, { status: 400 });
    console.error("[api] POST /api/migrate/batches failed:", safeErrorReason(error));
    return operationResult(
      { error: publicFailureMessage(error, "Internal server error") },
      { status: 500 },
    );
  }
}

export function listBatches(queryParams: URLSearchParams) {
  return listBatchItemsPaginated(parsePaginationParams(queryParams));
}

export async function dryRunBatch(input: Record<string, unknown>, operator?: string) {
  const denied = () =>
    operationResult({ error: "Dry run unavailable for this selection." }, { status: 403 });
  try {
    const resolve = () => {
      if (operator !== undefined) return assignedDryRunScope(operator, input);
      const parsed = parseBatch(input);
      if ("failure" in parsed) return parsed;
      const { body } = parsed;
      return { body, runs: body.profileRunId, binding: JSON.stringify(body) };
    };
    const scope = resolve();
    if ("failure" in scope) return scope.failure;
    const { body, runs, binding } = scope;
    const target = requireMigrationTargetProfile(body.targetProfileId);
    const api = resolveEffectiveSourceApiUrl(body);
    const revalidate = () => {
      const current = resolve();
      if (
        "failure" in current ||
        current.binding !== binding ||
        targetListError(requireMigrationTargetProfile(body.targetProfileId), body.targetOrg) ||
        requireMigrationTargetProfile(body.targetProfileId).apiUrl !== target.apiUrl ||
        resolveEffectiveSourceApiUrl(body) !== api
      )
        throw new Error("Dry run selection changed");
    };
    if (await dependencies.targetAdministrationError(body)) return denied();
    revalidate();
    return await repositoryReadiness(body, target, api, runs, revalidate);
  } catch {
    return denied();
  }
}
