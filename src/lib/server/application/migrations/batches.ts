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
import { saveDryRun, savedDryRun } from "$lib/server/migrate/database/dry-run-results";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { startBatch } from "$lib/server/migrate/manager";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { batchMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { profiledExportBytes } from "$lib/server/profile/database/inventories";
import { findMissingProfileProjectPaths } from "$lib/server/profile/database/repos";
import { findRepositoriesAwaitingAnalysis } from "$lib/server/profile/database/repository-analysis-runs";
import { getProfileRun } from "$lib/server/profile/database/runs";
import { profileSelectionError } from "$lib/server/profile/selection";
import { sourceEditionLabel } from "$lib/source/editions";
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

function dryRunScope(input: Record<string, unknown>, operator?: string) {
  if (operator !== undefined) return assignedDryRunScope(operator, input);
  const parsed = parseBatch(input);
  if ("failure" in parsed) return parsed;
  const { body } = parsed;
  const {
    sourceProvider,
    targetProfileId,
    targetOrg,
    groupRepositories,
    profileRunId,
    targetRepoVisibility,
  } = body;
  const selection = {
    sourceProvider,
    targetProfileId,
    targetOrg,
    groupRepositories,
    profileRunId,
    targetRepoVisibility,
    sourceApiUrl: resolveEffectiveSourceApiUrl(body),
    items: normalizedBatchRequests(body).map(({ sourceRepo, targetRepo }) => ({
      sourceRepo,
      targetRepo,
    })),
  };
  return { body, runs: body.profileRunId, binding: JSON.stringify(body), selection };
}

function resultRoute(body: BatchMigrationRequest) {
  const target = requireMigrationTargetProfile(body.targetProfileId);
  if (targetListError(target, body.targetOrg)) throw new Error("Target unavailable");
  return JSON.stringify([
    body.sourceProvider,
    resolveEffectiveSourceApiUrl(body),
    target.platform,
    target.apiUrl,
    target.id,
    body.targetOrg,
  ]);
}

function storedSelection(id: string, locals: App.Locals) {
  const saved = savedDryRun(id, locals?.user?.id ?? null);
  const scope = dryRunScope(
    saved.selection,
    locals?.user?.role === "operator" ? locals.user.id : undefined,
  );
  if ("failure" in scope || saved.route !== resultRoute(scope.body))
    throw new Error("Selection changed");
  const items = normalizedBatchRequests(scope.body);
  if (
    items.length !== saved.repositories.length ||
    items.some(
      ({ sourceRepo, targetRepo }, i) =>
        sourceRepo !== saved.repositories[i]?.sourceRepo ||
        targetRepo !== saved.repositories[i]?.targetRepo,
    )
  )
    throw new Error("Selection changed");
  return { scope, repositories: saved.repositories };
}

export function loadDryRun(id: string, locals: App.Locals) {
  const { scope, repositories } = storedSelection(id, locals);
  const { body, selection, runs } = scope;
  const { targetOrg } = body;
  const sourceProvider = body.sourceProvider ?? "github";
  const sourceApiUrl = resolveEffectiveSourceApiUrl(body);
  const source = sourceEditionLabel(sourceProvider, sourceApiUrl).label;
  let imports: string[][] | null = null;
  if (selection.groupRepositories === false) {
    imports = repositories.map(({ targetRepo }) => [targetRepo]);
  } else {
    try {
      const plan = planGhesImports(
        {
          sourceProvider,
          sourceApiUrl,
          targetPlatform: "ghes",
          targetOrg,
          items: repositories,
        },
        (provider, api, path) =>
          profiledExportBytes(provider, api, path, runs instanceof Map ? runs.get(path) : runs),
      );
      imports =
        plan?.imports.map((group) => group.repositories.map((row) => row.targetRepo!)) ?? null;
    } catch (error) {
      // An unknown size prevents grouping, but the saved API checks are still useful.
      if (!isKnownFailure(error) || error.code !== "export-preflight") throw error;
    }
  }
  return { id, repositories, source, targetOrg, imports };
}

export async function dryRunBatch(input: Record<string, unknown>, locals: App.Locals) {
  const denied = () =>
    operationResult({ error: "Dry run unavailable for this selection." }, { status: 403 });
  try {
    const resultId = input.resultId;
    if ("resultId" in input && (typeof resultId !== "string" || Object.keys(input).length !== 1))
      return denied();
    const operator = locals?.user?.role === "operator" ? locals.user.id : undefined;
    const resolve = () =>
      typeof resultId === "string"
        ? storedSelection(resultId, locals).scope
        : dryRunScope(input, operator);
    const scope = resolve();
    if ("failure" in scope) return scope.failure;
    const { body, runs, binding, selection } = scope;
    const target = requireMigrationTargetProfile(body.targetProfileId);
    const api = resolveEffectiveSourceApiUrl(body);
    const route = resultRoute(body);
    const revalidate = () => {
      const current = resolve();
      if (
        "failure" in current ||
        current.binding !== binding ||
        resultRoute(current.body) !== route
      )
        throw new Error("Dry run selection changed");
    };
    if (await dependencies.targetAdministrationError(body)) return denied();
    revalidate();
    const result = await repositoryReadiness(body, target, api, runs, revalidate);
    revalidate();
    if (!("repositories" in result.data)) return result;
    const id = saveDryRun(locals?.user?.id ?? null, selection, route, result.data.repositories);
    return operationResult({ id, repositories: result.data.repositories });
  } catch {
    return denied();
  }
}
