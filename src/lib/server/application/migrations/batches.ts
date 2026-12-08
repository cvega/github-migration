import { parsePaginationParams } from "$lib/migrate/types";
import { validateAuthAvailable } from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { isKnownFailure } from "$lib/server/core/known-failure";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import { VisibilityError } from "$lib/server/core/target-visibility";
import { listBatchItemsPaginated } from "$lib/server/migrate/database/batches";
import { startBatch } from "$lib/server/migrate/manager";
import { batchMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { findMissingProfileProjectPaths } from "$lib/server/profile/database/repos";
import { findRepositoriesAwaitingAnalysis } from "$lib/server/profile/database/repository-analysis-runs";
import { getProfileRun } from "$lib/server/profile/database/runs";
import { profileSelectionError } from "$lib/server/profile/selection";
import { operationResult } from "../operation-result";

const defaults = {
  findMissingProfileProjectPaths,
  findRepositoriesAwaitingAnalysis,
  getProfileRun,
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

export async function submitBatch(locals: App.Locals, input: Record<string, unknown>) {
  const validated = validateBody(batchMigrationSchema, input);
  if (!validated.ok) return operationResult({ error: validated.error }, { status: 400 });
  let body = validated.value;
  if (body.profileRunId) {
    const run = dependencies.getProfileRun(body.profileRunId);
    if (run?.state !== "completed")
      return operationResult({ error: "Profile run is not completed" }, { status: 400 });
    if (body.sourceProvider && body.sourceProvider !== run.sourceProvider)
      return operationResult(
        { error: "Batch provider does not match the profile run" },
        { status: 400 },
      );
    if (body.sourceApiUrl && body.sourceApiUrl !== run.sourceApiUrl)
      return operationResult(
        { error: "Batch source API URL does not match the profile run" },
        { status: 400 },
      );
    const sourceRepos = body.items?.map((item) => item.sourceRepo) ?? body.repos ?? [];
    const error = profileSelectionError(run, sourceRepos, dependencies);
    if (error) return operationResult({ error }, { status: 400 });
    body = { ...body, sourceProvider: run.sourceProvider, sourceApiUrl: run.sourceApiUrl };
  }
  const authError = validateAuthAvailable(body);
  if (authError) return operationResult({ error: authError }, { status: 400 });
  const targetError = await targetAdministrationError(body);
  if (targetError) return operationResult({ error: targetError }, { status: 403 });
  try {
    const batch = startBatch(body, undefined, locals?.user?.id ?? null);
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
