import type { BatchImportPreview } from "$lib/migrate/batch-import-preview";
import { type BatchMigrationRequest, parsePaginationParams } from "$lib/migrate/types";
import { validateAuthAvailable } from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { isKnownFailure } from "$lib/server/core/known-failure";
import { peopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { targetListError } from "$lib/server/core/target-list";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import {
  admittedVisibility,
  targetVisibility,
  VisibilityError,
} from "$lib/server/core/target-visibility";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { normalizedBatchRequests } from "$lib/server/migrate/batch-requests";
import { listBatchItemsPaginated } from "$lib/server/migrate/database/batches";
import { saveDryRun, savedDryRun } from "$lib/server/migrate/database/dry-run-results";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { MAX_BYTES, planGhesImports } from "$lib/server/migrate/ghes/import-plan";
import { startBatch } from "$lib/server/migrate/manager";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { batchMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import {
  profiledExportBytes,
  selectedRepositoryProfiles,
} from "$lib/server/profile/database/inventories";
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
  if ("resultId" in input || "migrate" in input) return launchDryRun(input, locals);
  return admitBatch(locals, input);
}

async function admitBatch(
  locals: App.Locals,
  input: Record<string, unknown>,
  resultAdmission?: {
    validate(): void;
    readSize: NonNullable<Parameters<typeof planGhesImports>[1]>;
  },
) {
  if (locals?.user?.role === "operator")
    return assignedLaunch(
      locals.user.id,
      input,
      dependencies.targetAdministrationError,
      resultAdmission?.validate,
    );
  const prepared = await prepareBatch(input);
  if ("failure" in prepared) return prepared.failure;
  const { body } = prepared;
  try {
    const policy = await profileDecisions(body);
    const blocked = policy?.decisions.message;
    if (blocked) return operationResult({ error: blocked }, { status: 409 });
    const audit = (id: string) =>
      recordOperatorAuditEvent(locals, {
        action: "batch.started",
        resourceType: "batch",
        resourceId: id,
      });
    const batch = startBatch(
      { ...body, policyPeople: policy?.policyPeople },
      undefined,
      locals?.user?.id ?? null,
      resultAdmission && {
        ...resultAdmission,
        validate: (id) => {
          resultAdmission.validate();
          audit(id);
        },
      },
    );
    if (!resultAdmission) audit(batch.id);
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
    lockSource: body.lockSource,
    archiveSource: body.archiveSource,
    skipReleases: body.skipReleases,
    noSslVerify: body.noSslVerify,
    directPassthrough: body.directPassthrough,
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

type StoredScope = ReturnType<typeof storedSelection>["scope"];

function boundSize(runs: StoredScope["runs"]): NonNullable<Parameters<typeof planGhesImports>[1]> {
  return (provider, api, path) =>
    profiledExportBytes(provider, api, path, runs instanceof Map ? runs.get(path) : runs);
}

// API observations belong to the saved check. Grouping uses the current bound size,
// just like the planner. Bind the button to the displayed subset if those sizes change.
function sizedResult<T extends ReturnType<typeof savedDryRun>["repositories"][number]>(
  scope: StoredScope,
  rows: T[],
) {
  const { body, runs } = scope;
  const api = resolveEffectiveSourceApiUrl(body);
  const readSize = boundSize(runs);
  const repositories = rows.map((row) => {
    const exportSizeUnknown =
      body.groupRepositories !== false &&
      readSize(body.sourceProvider ?? "github", api, row.sourceRepo) === null;
    return {
      ...row,
      exportSizeUnknown,
      status: exportSizeUnknown && row.status === "ready" ? ("unavailable" as const) : row.status,
    };
  });
  const ready = repositories.filter((row) => row.status === "ready").map((row) => row.targetRepo);
  return { repositories, selectionKey: Bun.SHA256.hash(JSON.stringify(ready), "hex") };
}

function readySelection(scope: StoredScope, ready: Set<string>) {
  const { selection } = scope;
  if ("projects" in selection) {
    const projects = selection.projects
      .map((project) => ({
        ...project,
        repos: project.repos.filter((repo) => ready.has(repo)),
      }))
      .filter((project) => project.repos.length);
    return { ...selection, projects };
  }
  return { ...selection, items: selection.items.filter((item) => ready.has(item.targetRepo)) };
}

function launchEvidence(scope: StoredScope) {
  const { body, runs } = scope;
  const api = resolveEffectiveSourceApiUrl(body);
  const target = requireMigrationTargetProfile(body.targetProfileId);
  const profiles = selectedRepositoryProfiles(
    body.sourceProvider ?? "github",
    api,
    normalizedBatchRequests(body).map((item) => item.sourceRepo),
    runs,
  );
  return JSON.stringify([
    scope.binding,
    profiles,
    targetVisibility(target),
    peopleWhoLeftPolicy(target),
    listIdentityMappings(target.apiUrl, body.targetOrg, new URL(api).origin),
  ]);
}

async function launchDryRun(input: Record<string, unknown>, locals: App.Locals) {
  const denied = () =>
    operationResult(
      { error: "Migration unavailable for this dry run. Check access and run the checks again." },
      { status: 403 },
    );
  const { resultId, migrate } = input;
  if (
    typeof resultId !== "string" ||
    (migrate !== "ready" && migrate !== "all") ||
    Object.keys(input).length !== 3
  )
    return denied();
  try {
    const resolve = () => storedSelection(resultId, locals);
    const { scope, repositories: saved } = resolve();
    const { repositories, selectionKey } = sizedResult(scope, saved);
    if (input.selectionKey !== selectionKey) return denied();
    const ready = new Set(
      repositories.filter((r) => r.status === "ready").map((r) => r.targetRepo),
    );
    if (!ready.size || (migrate === "all" && ready.size !== repositories.length)) return denied();
    const selection = readySelection(scope, ready);
    const binding = launchEvidence(scope);
    const validate = () => {
      if (launchEvidence(resolve().scope) !== binding) throw new Error("Dry run selection changed");
    };
    const operator = locals?.user?.role === "operator" ? locals.user.id : undefined;
    const subset = dryRunScope(selection, operator);
    if ("failure" in subset || (await dependencies.targetAdministrationError(subset.body)))
      return denied();
    validate();
    const { body, runs } = subset;
    const checks = await repositoryReadiness(
      body,
      requireMigrationTargetProfile(body.targetProfileId),
      resolveEffectiveSourceApiUrl(body),
      runs,
      () => {
        if (resolve().scope.binding !== scope.binding) throw new Error("Dry run selection changed");
      },
    );
    validate();
    if (
      !("repositories" in checks.data) ||
      checks.data.repositories.some((r) => r.status !== "ready")
    )
      return operationResult(
        { error: "Readiness changed. Run the dry run again." },
        { status: 409 },
      );
    return await admitBatch(locals, selection, {
      validate,
      readSize: boundSize(runs),
    });
  } catch {
    return denied();
  }
}

export function loadDryRun(id: string, locals: App.Locals) {
  const { scope, repositories: saved } = storedSelection(id, locals);
  const { repositories, selectionKey } = sizedResult(scope, saved);
  const { body, selection, runs } = scope;
  const { targetOrg } = body;
  const sourceProvider = body.sourceProvider ?? "github";
  const sourceApiUrl = resolveEffectiveSourceApiUrl(body);
  const source = sourceEditionLabel(sourceProvider, sourceApiUrl).label;
  let imports: string[][] | null = null;
  if (selection.groupRepositories === false) {
    imports = repositories.map(({ targetRepo }) => [targetRepo]);
  } else if (!repositories.some((row) => row.exportSizeUnknown)) {
    const plan = planGhesImports(
      {
        sourceProvider,
        sourceApiUrl,
        targetPlatform: "ghes",
        targetOrg,
        items: repositories,
      },
      boundSize(runs),
    );
    imports =
      plan?.imports.map((group) => group.repositories.map((row) => row.targetRepo!)) ?? null;
  }
  return { id, repositories, selectionKey, source, targetOrg, imports };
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
    return operationResult({ id, ...sizedResult(scope, result.data.repositories) });
  } catch {
    return denied();
  }
}
