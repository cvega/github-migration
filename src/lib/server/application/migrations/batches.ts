import type { BatchImportPreview } from "$lib/migrate/batch-import-preview";
import { type BatchMigrationRequest, parsePaginationParams } from "$lib/migrate/types";
import {
  rejectUnauthenticatedHold,
  validateAuthAvailable,
} from "$lib/server/application/migration-policy";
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
import {
  type DryRunMappingEvidence,
  saveDryRun,
  savedDryRun,
} from "$lib/server/migrate/database/dry-run-results";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import {
  collectGitLabDryRunIdentities,
  DryRunExportCleanupError,
} from "$lib/server/migrate/executors/gitlab-dry-run";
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
import { mappingParts } from "$lib/source/mapping-key";
import { supportsGroupedImports } from "$lib/source-provider";
import { getServerSourceProviderAdapter } from "../adapters/source-providers";
import { type OperationResult, operationResult } from "../operation-result";
import {
  assignedDryRunScope,
  assignedLaunch,
  assignedPreview,
  checkedSelection,
} from "./assigned-batch";
import { repositoryReadiness } from "./dry-run";
import { profileDecisions } from "./profile-decisions";

const defaults = {
  findMissingProfileProjectPaths,
  findRepositoriesAwaitingAnalysis,
  getProfileRun,
  targetAdministrationError,
  collectGitLabDryRunIdentities: collectGitLabDryRunIdentities as
    | typeof collectGitLabDryRunIdentities
    | null,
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

export async function previewAssignedBatch(locals: App.Locals, input: Record<string, unknown>) {
  const userId = locals.user!.id;
  const check = dependencies.targetAdministrationError;
  if (!("resultId" in input)) return assignedPreview(userId, input, check);
  try {
    const { resultId, ...fields } = input;
    if (
      typeof resultId !== "string" ||
      Object.keys(fields).some((k) => !["review", "reviewId", "person"].includes(k))
    )
      throw new Error("Invalid review");
    const { scope, context, mappingEvidence } = resultContext(resultId, locals);
    const { selection } = scope;
    if (!("projects" in selection)) throw new Error("Invalid selection");
    const preview = await assignedPreview(userId, { ...selection, ...fields }, check, context);
    if (!("reviewId" in preview.data) || !preview.data.reviewId) return preview;
    const { saved, approvals, revalidate } = checkedSelection(
      userId,
      { ...selection, reviewId: preview.data.reviewId },
      context,
    );
    if (!saved) throw new Error("Review unavailable");
    const observations = await probeSelection(scope, revalidate, approvals);
    revalidate();
    if (!("repositories" in observations.data)) throw new Error("Checks unavailable");
    saved.repositories = evaluateSavedMappings(
      scope,
      observations.data.repositories,
      mappingEvidence,
      approvals,
    );
    return operationResult({ ...preview.data, result: sizedResult(scope, saved.repositories) });
  } catch {
    return operationResult({ error: "Review mappings again." }, { status: 403 });
  }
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
    id: string;
    validate(): void;
    readSize: NonNullable<Parameters<typeof planGhesImports>[1]>;
    reviewedGroups?: NonNullable<Parameters<typeof planGhesImports>[2]>;
    mappingEvidence?: DryRunMappingEvidence;
  },
) {
  const denied = rejectUnauthenticatedHold(locals, input.holdForVerification);
  if (denied) return denied;
  if (locals?.user?.role === "operator")
    return assignedLaunch(
      locals.user.id,
      input,
      dependencies.targetAdministrationError,
      resultAdmission,
    );
  const prepared = await prepareBatch(input);
  if ("failure" in prepared) return prepared.failure;
  const { body } = prepared;
  try {
    const archive = resultAdmission?.mappingEvidence;
    const policy = await profileDecisions(body, undefined, undefined, archive);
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
      policy?.roleSnapshot,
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
    holdForVerification: body.holdForVerification,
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

function resultRoute({ body, runs, selection }: StoredScope) {
  const target = requireMigrationTargetProfile(body.targetProfileId);
  if (targetListError(target, body.targetOrg)) throw new Error("Target unavailable");
  return JSON.stringify([
    body.sourceProvider,
    resolveEffectiveSourceApiUrl(body),
    target.platform,
    target.apiUrl,
    target.id,
    body.targetOrg,
    // Assigned projects resolve to the current profile. Never substitute a newer run for a saved result.
    ...(runs instanceof Map
      ? [Bun.SHA256.hash(JSON.stringify([selection, [...runs]]), "hex")]
      : []),
  ]);
}

type SavedDryRun = ReturnType<typeof savedDryRun>;

function approvedArchiveMappings(scope: StoredScope) {
  const api = resolveEffectiveSourceApiUrl(scope.body);
  const target = requireMigrationTargetProfile(scope.body.targetProfileId);
  if (
    !getServerSourceProviderAdapter(scope.body.sourceProvider ?? "github").dryRunArchiveEvidence ||
    target.platform !== "ghes"
  )
    throw new Error("Unexpected archive evidence");
  return new Set(
    listIdentityMappings(target.apiUrl, scope.body.targetOrg, new URL(api).origin)
      .filter((row) => row.status === "approved" && row.targetLogin)
      .map((row) => `${row.sourceKind}\0${row.sourceIdentity}`),
  );
}

function archiveMappingKey(kind: "user" | "team", key: string) {
  const sourceKind = kind === "team" ? "ghe-migrator:gitlab:team" : "ghe-migrator:gitlab";
  return `${sourceKind}\0${key}`;
}

function archiveMappingReview(scope: StoredScope, evidence: SavedDryRun["mappingEvidence"]) {
  if (!evidence) return;
  const approved = approvedArchiveMappings(scope);
  return evidence.flatMap(({ repositories, identities }) => {
    const unresolved = identities.flatMap(({ kind, key }) => {
      const name = mappingParts(key)?.name;
      return name && !approved.has(archiveMappingKey(kind, key)) ? [{ kind, name }] : [];
    });
    return unresolved.length ? [{ repositories, unresolved }] : [];
  });
}

function evaluateSavedMappings(
  scope: StoredScope,
  repositories: SavedDryRun["repositories"],
  evidence: SavedDryRun["mappingEvidence"],
  approvals?: Map<string, string>,
) {
  if (!evidence) return repositories;
  const approved = approvedArchiveMappings(scope);
  const teamFree =
    evidence.flatMap(({ repositories }) => repositories).length === repositories.length &&
    evidence.every(({ identities }) => identities.every(({ kind }) => kind !== "team"));
  if (teamFree && approvals)
    for (const key of approvals.keys()) approved.add(archiveMappingKey("user", key));
  const missingByPath = new Map(
    evidence.flatMap(({ repositories: paths, identities }) => {
      const missing = { user: 0, team: 0 };
      for (const { kind, key } of identities) {
        if (!approved.has(archiveMappingKey(kind, key))) missing[kind]++;
      }
      return paths.map((path) => [path, missing] as const);
    }),
  );
  return repositories.map((row) => {
    const missing = missingByPath.get(row.sourceRepo);
    if (!missing)
      return {
        ...row,
        people: { coverage: "unavailable" as const, missing: null, lookupUnavailable: false },
        teams: { coverage: "unavailable" as const, missing: null },
        status:
          archiveReadinessStatus(row, { user: 0, team: 0 }) === "blocked"
            ? ("blocked" as const)
            : ("unavailable" as const),
      };
    return {
      ...row,
      people: { coverage: "exact" as const, missing: missing.user, lookupUnavailable: false },
      teams: { coverage: "exact" as const, missing: missing.team },
      status: archiveReadinessStatus(row, missing),
    };
  });
}

function archiveReadinessStatus(
  row: SavedDryRun["repositories"][number],
  missing: { user: number; team: number },
): SavedDryRun["repositories"][number]["status"] {
  if (
    missing.user ||
    missing.team ||
    row.source === "unreadable" ||
    row.targetName === "taken" ||
    row.visibility === "disallowed" ||
    row.shareAccess === "unsupported"
  )
    return "blocked";
  if (
    row.source !== "readable" ||
    row.targetName !== "available" ||
    row.visibility !== "allowed" ||
    row.shareAccess !== "limited"
  )
    return "unavailable";
  return "ready";
}

function storedSelection(id: string, locals: App.Locals) {
  const saved = savedDryRun(id, locals?.user?.id ?? null);
  const scope = dryRunScope(
    saved.selection,
    locals?.user?.role === "operator" ? locals.user.id : undefined,
  );
  if ("failure" in scope || saved.route !== resultRoute(scope))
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
  return {
    scope,
    repositories: evaluateSavedMappings(scope, saved.repositories, saved.mappingEvidence),
    mappingEvidence: saved.mappingEvidence,
  };
}

type StoredScope = Exclude<ReturnType<typeof dryRunScope>, { failure: unknown }>;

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

function resultContext(id: string, locals: App.Locals) {
  const initial = storedSelection(id, locals);
  const evidence = ({ scope, repositories, mappingEvidence }: typeof initial) =>
    JSON.stringify([scope.selection, repositories, mappingEvidence, launchEvidence(scope)]);
  const binding = evidence(initial);
  const validate = () => {
    if (evidence(storedSelection(id, locals)) !== binding)
      throw new Error("Dry run selection changed");
  };
  return { ...initial, context: { id, validate, mappingEvidence: initial.mappingEvidence } };
}

function probeSelection(
  scope: StoredScope,
  revalidate: () => void,
  approvals?: Map<string, string>,
) {
  const { body, runs } = scope;
  return repositoryReadiness(
    body,
    requireMigrationTargetProfile(body.targetProfileId),
    resolveEffectiveSourceApiUrl(body),
    runs,
    revalidate,
    approvals,
  );
}

function reviewedResult(
  operator: string | undefined,
  scope: StoredScope,
  reviewId: unknown,
  context: ReturnType<typeof resultContext>["context"],
) {
  if (!operator || typeof reviewId !== "string" || !("projects" in scope.selection))
    throw new Error("Invalid review");
  const review = checkedSelection(operator, { ...scope.selection, reviewId }, context);
  if (!review.saved?.repositories) throw new Error("Refresh review");
  return {
    rows: review.saved.repositories,
    approvals: review.approvals,
    context: { ...context, validate: review.revalidate },
  };
}

function readyArchiveImports(
  rows: SavedDryRun["repositories"],
  ready: Set<string>,
  mappingEvidence: SavedDryRun["mappingEvidence"],
) {
  if (!mappingEvidence) return;
  const readyPaths = new Set(
    rows.filter((row) => ready.has(row.targetRepo)).map((row) => row.sourceRepo),
  );
  const reviewedImports = mappingEvidence.filter(({ repositories }) =>
    repositories.some((path) => readyPaths.has(path)),
  );
  if (
    reviewedImports.some(({ repositories }) => repositories.some((path) => !readyPaths.has(path)))
  )
    throw new Error("Select whole reviewed imports");
  return reviewedImports;
}

function dryRunLaunchRequest(input: Record<string, unknown>) {
  const { resultId, migrate, reviewId } = input;
  if (
    typeof resultId !== "string" ||
    (migrate !== "ready" && migrate !== "all") ||
    Object.keys(input).some((k) => !["resultId", "migrate", "selectionKey", "reviewId"].includes(k))
  )
    throw new Error("Invalid launch");
  return { resultId, migrate, reviewId };
}

function launchSelection(input: Record<string, unknown>, locals: App.Locals) {
  const { resultId, migrate, reviewId } = dryRunLaunchRequest(input);
  const { scope, repositories: saved, mappingEvidence, context } = resultContext(resultId, locals);
  const operator = locals?.user?.role === "operator" ? locals.user.id : undefined;
  // A reviewed subset uses the refreshed observations but must pass its own mapping checks.
  const review =
    "reviewId" in input ? reviewedResult(operator, scope, reviewId, context) : undefined;
  const rows = review?.rows ?? saved;
  const approvals = migrate === "all" ? review?.approvals : undefined;
  const { repositories, selectionKey } = sizedResult(scope, rows);
  if (input.selectionKey !== selectionKey) throw new Error("Selection changed");
  const ready = new Set(repositories.filter((r) => r.status === "ready").map((r) => r.targetRepo));
  if (!ready.size || (migrate === "all" && ready.size !== repositories.length))
    throw new Error("Not ready");
  const reviewedImports = readyArchiveImports(rows, ready, mappingEvidence);
  const selection = readySelection(scope, ready);
  const subset = dryRunScope(selection, operator);
  if ("failure" in subset) throw new Error("Invalid subset");
  return {
    subset,
    selection: { ...selection, ...(approvals && { reviewId }) },
    context: review?.context ?? context,
    approvals,
    mappingEvidence: reviewedImports,
  };
}

async function launchDryRun(input: Record<string, unknown>, locals: App.Locals) {
  try {
    const { subset, selection, context, approvals, mappingEvidence } = launchSelection(
      input,
      locals,
    );
    const denied = rejectUnauthenticatedHold(locals, subset.body.holdForVerification);
    if (denied) return denied;
    if (await dependencies.targetAdministrationError(subset.body))
      throw new Error("Target unavailable");
    context.validate();
    const checks = await probeSelection(subset, context.validate, approvals);
    context.validate();
    if (
      !("repositories" in checks.data) ||
      evaluateSavedMappings(subset, checks.data.repositories, mappingEvidence, approvals).some(
        (r) => r.status !== "ready",
      )
    )
      return operationResult(
        { error: "Readiness changed. Run the dry run again." },
        { status: 409 },
      );
    return await admitBatch(locals, selection, {
      ...context,
      mappingEvidence,
      readSize: boundSize(subset.runs),
      reviewedGroups: mappingEvidence?.map(({ repositories }) => repositories),
    });
  } catch {
    return operationResult(
      { error: "Migration unavailable for this dry run. Check access and run the checks again." },
      { status: 403 },
    );
  }
}

function displayedArchiveGroups(
  rows: SavedDryRun["repositories"],
  evidence: DryRunMappingEvidence,
) {
  const remaining = new Map(rows.map(({ sourceRepo, targetRepo }) => [sourceRepo, targetRepo]));
  const groups = evidence.map(({ repositories }) =>
    repositories.map((path) => {
      const target = remaining.get(path);
      if (!target) throw new Error("Reviewed import selection changed");
      remaining.delete(path);
      return target;
    }),
  );
  return [...groups, ...Array.from(remaining.values(), (target) => [target])];
}

export function loadDryRun(id: string, locals: App.Locals) {
  const { scope, repositories: saved, mappingEvidence } = storedSelection(id, locals);
  const { repositories, selectionKey } = sizedResult(scope, saved);
  const { body, selection, runs } = scope;
  const { targetOrg } = body;
  const sourceProvider = body.sourceProvider ?? "github";
  const sourceApiUrl = resolveEffectiveSourceApiUrl(body);
  const source = sourceEditionLabel(sourceProvider, sourceApiUrl).label;
  let imports: string[][] | null = null;
  if (mappingEvidence) {
    imports = displayedArchiveGroups(repositories, mappingEvidence);
  } else if (selection.groupRepositories === false) {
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
  return {
    id,
    repositories,
    selectionKey,
    source,
    targetOrg,
    imports,
    holdForVerification: !!body.holdForVerification,
    archiveMappingReview: archiveMappingReview(scope, mappingEvidence),
    archiveMappingsUrl:
      mappingEvidence && locals.user?.role !== "operator"
        ? `/mannequins?${new URLSearchParams({ target: body.targetProfileId!, org: targetOrg })}`
        : undefined,
    assignedPath:
      "target" in scope
        ? {
            source: `${source} · ${new URL(sourceApiUrl).host}`,
            destination: `${new URL(scope.target.webUrl).hostname} / ${targetOrg}`,
          }
        : undefined,
  };
}

function dryRunExportGroups(
  { body, runs }: StoredScope,
  rows: SavedDryRun["repositories"],
  sourceApiUrl: string,
  targetPlatform: ReturnType<typeof requireMigrationTargetProfile>["platform"],
) {
  if (body.groupRepositories === false) return rows.map(({ sourceRepo }) => [sourceRepo]);
  const readSize = boundSize(runs);
  const items = rows.filter(
    ({ sourceRepo }) => readSize("gitlab", sourceApiUrl, sourceRepo) !== null,
  );
  const plan = planGhesImports(
    {
      sourceProvider: "gitlab",
      sourceApiUrl,
      targetPlatform,
      targetOrg: body.targetOrg,
      items,
    },
    readSize,
  );
  return (
    plan?.imports
      .filter(({ sizeBytes }) => sizeBytes <= MAX_BYTES)
      .map(({ repositories }) => repositories.map(({ sourceRepo }) => sourceRepo)) ?? []
  );
}

async function gitLabMappingEvidence(
  scope: StoredScope,
  rows: SavedDryRun["repositories"],
  revalidate: () => void,
  signal?: AbortSignal,
) {
  const { body } = scope;
  const collect = dependencies.collectGitLabDryRunIdentities;
  if (
    !collect ||
    !getServerSourceProviderAdapter(body.sourceProvider ?? "github").dryRunArchiveEvidence
  )
    return undefined;
  const eligible = new Set(
    rows
      .filter((row) => archiveReadinessStatus(row, { user: 0, team: 0 }) === "ready")
      .map(({ sourceRepo }) => sourceRepo),
  );
  const sourceApiUrl = resolveEffectiveSourceApiUrl(body);
  const target = requireMigrationTargetProfile(body.targetProfileId);
  const groups = dryRunExportGroups(scope, rows, sourceApiUrl, target.platform);
  const visibility =
    ("targetRepoVisibility" in body ? body.targetRepoVisibility : undefined) ??
    targetVisibility(target).preselected;
  const evidence: NonNullable<SavedDryRun["mappingEvidence"]> = [];
  for (const paths of groups) {
    if (paths.some((path) => !eligible.has(path))) continue;
    let identities: Awaited<ReturnType<typeof collect>>;
    try {
      identities = await collect(
        {
          sourceApiUrl,
          targetId: target.id,
          targetWebUrl: target.webUrl,
          repositories: paths.map((path) => ({ path, visibility })),
          revalidate,
        },
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      revalidate();
      if (error instanceof DryRunExportCleanupError) throw error;
      continue;
    }
    evidence.push({
      repositories: paths,
      identities: identities.map(({ kind, key }) => {
        if (!key) throw new Error("Dry-run identity unavailable");
        return { kind, key };
      }),
    });
  }
  return evidence;
}

export async function dryRunBatch(
  input: Record<string, unknown>,
  locals: App.Locals,
  signal?: AbortSignal,
) {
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
    const { body, binding, selection } = scope;
    const holdDenied = rejectUnauthenticatedHold(locals, body.holdForVerification);
    if (holdDenied) return holdDenied;
    const route = resultRoute(scope);
    const revalidate = () => {
      const current = resolve();
      if ("failure" in current || current.binding !== binding || resultRoute(current) !== route)
        throw new Error("Dry run selection changed");
    };
    if (await dependencies.targetAdministrationError(body)) return denied();
    revalidate();
    const result = await probeSelection(scope, revalidate);
    revalidate();
    if (!("repositories" in result.data)) return result;
    const evidence = await gitLabMappingEvidence(
      scope,
      result.data.repositories,
      revalidate,
      signal,
    );
    revalidate();
    const repositories = evaluateSavedMappings(scope, result.data.repositories, evidence);
    const id = saveDryRun(locals?.user?.id ?? null, selection, route, repositories, evidence);
    return operationResult({ id, ...sizedResult(scope, repositories) });
  } catch {
    return denied();
  }
}
