import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { CreateMigrationRequest, Migration, MigrationEvent } from "$lib/migrate/types";
import { resolveSourceAuth, resolveTargetAuth } from "$lib/server/core/auth";
import { configIssueOf } from "$lib/server/core/config-issue";
import {
  createClients,
  doesOrgExist,
  doesRepoExist,
  type GitHubClients,
  getRepoCounts,
  getRepoSize,
  isGhecSource,
  sourceBaseUrl,
} from "$lib/server/core/github";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { updateCheckpoint, updateMigrationSourceSize } from "../database/migrations";
import {
  checkGhesVersion,
  IncompleteArchivePairError,
  resolveMigrationArchives,
} from "../github/exports";
import {
  abortRepositoryMigration,
  archiveRepository,
  getRepositoryNodeId,
} from "../github/migration-source";
import type { MigrationEventEmitter } from "../github/monitor";
import { isDefinitiveExportRejection } from "../ports/source-runtime";
import { isMigrationRetirement } from "../runs/retirement";
import { determineAuthModeFromRequest } from "../validate";
import { executeArchiveToGhec, monitorGhecMigration } from "./archive-to-ghec";
import { createRunningMigration } from "./native-to-ghec";

const defaultDependencies = {
  abortMigration: abortRepositoryMigration,
  archiveRepository,
  checkGhesVersion,
  createClients,
  doesOrgExist,
  doesRepoExist,
  executeArchiveToGhec,
  getRepoCounts,
  getRepoSize,
  getRepositoryNodeId,
  monitorGhecMigration,
  requireTargetProfile: requireMigrationTargetProfile,
  resolveArchives: resolveMigrationArchives,
  resolveSourceAuth,
  resolveTargetAuth,
  updateCheckpoint,
  updateMigrationSourceSize,
};
let dependencies = { ...defaultDependencies };

export function __setGitHubToGhecDependenciesForTests(
  overrides: Partial<typeof defaultDependencies>,
): () => void {
  dependencies = { ...defaultDependencies, ...overrides };
  return () => {
    dependencies = { ...defaultDependencies };
  };
}

export interface GitHubToGhecOptions extends CreateMigrationRequest {
  id?: string;
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
}

function createMigration(options: GitHubToGhecOptions): Migration {
  if ((options.sourceProvider ?? "github") !== "github") {
    throw new TypeError("GitHub executor requires sourceProvider 'github'");
  }
  const targetProfile = dependencies.requireTargetProfile(options.targetProfileId);
  if (targetProfile.platform !== "ghec") {
    throw new TypeError("GitHub-to-GHEC executor requires a GHEC target profile");
  }
  return createRunningMigration({
    request: options,
    sourceProvider: "github",
    sourceApiUrl: options.sourceApiUrl || "https://api.github.com",
    targetProfile,
  });
}

function emitStep(
  emit: MigrationEventEmitter,
  migrationId: string,
  message: string,
  postTerminal?: Extract<MigrationEvent, { eventType: "step" }>["payload"]["postTerminal"],
): void {
  emit({
    migrationId,
    eventType: "step",
    phase: null,
    payload: { message, ...(postTerminal ? { postTerminal } : {}) },
    createdAt: new Date().toISOString(),
  });
}

async function preflight(
  clients: GitHubClients,
  migration: Migration,
  emit: MigrationEventEmitter,
): Promise<void> {
  if (!isGhecSource(migration.sourceApiUrl)) {
    const version = await dependencies.checkGhesVersion(clients.source);
    emitStep(emit, migration.id, `GHES version OK: ${version}`);
  }
  if (!(await dependencies.doesOrgExist(clients.target, migration.targetOrg))) {
    throw new Error(`Target organization "${migration.targetOrg}" does not exist on GHEC`);
  }
  if (await dependencies.doesRepoExist(clients.target, migration.targetOrg, migration.targetRepo)) {
    emitStep(
      emit,
      migration.id,
      `Target repo ${migration.targetOrg}/${migration.targetRepo} already exists - GitHub will reject the import if the name is taken. Delete or rename it on the target, then restart.`,
    );
  }
  emitStep(emit, migration.id, "Pre-flight checks passed");
}

/** Clients for a running attempt, authorized by its request-scoped credentials when present. */
function createRequestClients(options: GitHubToGhecOptions, migration: Migration): GitHubClients {
  return dependencies.createClients({
    sourceApiUrl: migration.sourceApiUrl,
    sourceAuth: dependencies.resolveSourceAuth(
      options.sourceToken,
      options.sourceApp,
      migration.sourceApiUrl,
    ),
    targetApiUrl: migration.targetApiUrl,
    targetAuth: dependencies.resolveTargetAuth(options.targetToken, options.targetApp),
    noSslVerify: options.noSslVerify,
  });
}

async function cancelRemoteMigration(
  options: GitHubToGhecOptions,
  migration: Migration,
): Promise<void> {
  if (!migration.githubMigrationId) return;
  try {
    const clients = createRequestClients(options, migration);
    const aborted = await dependencies.abortMigration(
      clients.targetGraphql,
      migration.githubMigrationId,
    );
    migration.state = aborted ? "cancelled" : "reconciliation_required";
    if (!aborted) migration.failureReason = "Remote migration could not be confirmed cancelled";
  } catch {
    migration.state = "reconciliation_required";
    migration.failureReason = "Remote migration could not be confirmed cancelled";
  }
}

function completeFailure(migration: Migration, reason: string): void {
  migration.completedAt = new Date().toISOString();
  migration.elapsedSeconds = (Date.now() - new Date(migration.startedAt).getTime()) / 1_000;
  migration.failureReason ||= reason;
}

/**
 * What a running attempt has done that decides its failure classification:
 * the operator-facing reason for the current stage, the last source-export
 * checkpoint and whether the GHEC import start may have been accepted.
 */
interface RunProgress {
  reason: string;
  sourceCheckpoint?: "source_export" | "archive_upload";
  remoteStartMayHaveSucceeded: boolean;
}

async function recordSourceMeasurements(clients: GitHubClients, migration: Migration) {
  try {
    migration.sourceCounts = await dependencies.getRepoCounts(
      clients.source,
      clients.sourceGraphql,
      migration.sourceOrg,
      migration.sourceRepo,
    );
  } catch {
    // Source counts are supplementary.
  }
  const sourceSizeKb = await dependencies.getRepoSize(
    clients.source,
    migration.sourceOrg,
    migration.sourceRepo,
  );
  if (sourceSizeKb !== null) {
    migration.sourceSizeKb = sourceSizeKb;
    dependencies.updateMigrationSourceSize(migration.id, sourceSizeKb);
  }
}

function prepareArchives(
  clients: GitHubClients,
  migration: Migration,
  options: GitHubToGhecOptions,
  progress: RunProgress,
) {
  progress.reason =
    "Could not prepare source archives; check the source export and archive configuration";
  if (isGhecSource(migration.sourceApiUrl))
    dependencies.updateCheckpoint(migration.id, "archiving");
  return dependencies.resolveArchives(
    clients,
    migration,
    { ...options, signal: options.signal },
    (message) => emitStep(options.emit, migration.id, message),
    // Each source-export window is saved before its write so a lost response
    // is classified from durable evidence.
    (pending) => {
      const step = pending ? "source_export" : "archive_upload";
      dependencies.updateCheckpoint(migration.id, step);
      progress.sourceCheckpoint = step;
    },
  );
}

async function importArchives(
  clients: GitHubClients,
  migration: Migration,
  options: GitHubToGhecOptions,
  archives: Awaited<ReturnType<typeof prepareArchives>>,
  progress: RunProgress,
): Promise<Migration> {
  progress.reason = "Could not prepare the GHEC import; check source and target access";
  const [sourceToken, targetToken] = await Promise.all([
    clients.getSourceToken(),
    clients.getTargetToken(),
  ]);
  return dependencies.executeArchiveToGhec({
    clients,
    migration,
    request: options,
    sourceRepoUrl: `${sourceBaseUrl(migration.sourceApiUrl)}/${migration.sourceOrg}/${migration.sourceRepo}`,
    sourceToken,
    targetToken,
    ...archives,
    signal: options.signal,
    emit: options.emit,
    markRemoteStartMayHaveSucceeded: (unknown) => {
      progress.remoteStartMayHaveSucceeded = unknown;
    },
  });
}

/** Archive the source after a successful import; the outcome is reported, never fatal. */
async function archiveSourceRepository(
  clients: GitHubClients,
  migration: Migration,
  emit: MigrationEventEmitter,
): Promise<void> {
  try {
    const repositoryId = await dependencies.getRepositoryNodeId(
      clients.sourceGraphql,
      migration.sourceOrg,
      migration.sourceRepo,
    );
    if (!(await dependencies.archiveRepository(clients.sourceGraphql, repositoryId))) {
      throw new Error("Source archival was not confirmed");
    }
    emitStep(
      emit,
      migration.id,
      `Source repository ${migration.sourceOrg}/${migration.sourceRepo} archived`,
      {
        operation: "source_archive",
        outcome: "succeeded",
      },
    );
  } catch {
    emitStep(
      emit,
      migration.id,
      "Source archival could not be confirmed; check the source repository",
      {
        operation: "source_archive",
        outcome: "failed",
      },
    );
  }
}

export async function runGitHubToGhecMigration(options: GitHubToGhecOptions): Promise<Migration> {
  const migration = createMigration(options);
  const progress: RunProgress = {
    reason: "GitHub preflight failed; check the source version and source and target access",
    remoteStartMayHaveSucceeded: false,
  };
  try {
    const clients = createRequestClients(options, migration);
    emitStep(
      options.emit,
      migration.id,
      `Starting migration: ${migration.sourceOrg}/${migration.sourceRepo} -> ${migration.targetOrg}/${migration.targetRepo}`,
    );
    dependencies.updateCheckpoint(migration.id, "preflight", {
      authMode: determineAuthModeFromRequest(options),
    });
    await preflight(clients, migration, options.emit);
    await recordSourceMeasurements(clients, migration);
    const archives = await prepareArchives(clients, migration, options, progress);
    const result = await importArchives(clients, migration, options, archives, progress);
    if (result.state !== "succeeded") return result;

    dependencies.updateCheckpoint(migration.id, "post_migration");
    if (options.archiveSource) await archiveSourceRepository(clients, migration, options.emit);
    return result;
  } catch (error) {
    return settleRunFailure(error, options, migration, progress);
  }
}

function isDefinitiveSourceRejection(error: unknown): boolean {
  return error instanceof Error && "status" in error && isDefinitiveExportRejection(error.status);
}

/**
 * The reason to hold a run whose source exports may exist: a pending export
 * without a definitive rejection, or accepted exports that no import has
 * consumed yet. Returns null when the source holds no unreviewed export.
 */
function sourceExportHoldReason(
  error: unknown,
  migration: Migration,
  progress: RunProgress,
): string | null {
  if (progress.sourceCheckpoint === "source_export" && !isDefinitiveSourceRejection(error)) {
    return error instanceof IncompleteArchivePairError
      ? error.message
      : "Source export outcome is unknown; check the source before restarting";
  }
  if (
    progress.sourceCheckpoint === "archive_upload" &&
    !progress.remoteStartMayHaveSucceeded &&
    !migration.githubMigrationId
  ) {
    return "Source exports were accepted; check the source exports before restarting";
  }
  return null;
}

/** An operator cancel aborts a confirmed import and never guesses at an unconfirmed one. */
async function settleOperatorCancel(
  options: GitHubToGhecOptions,
  migration: Migration,
  progress: RunProgress,
): Promise<void> {
  progress.reason = "Migration cancelled";
  if (migration.githubMigrationId) await cancelRemoteMigration(options, migration);
  else if (progress.remoteStartMayHaveSucceeded) {
    migration.state = "reconciliation_required";
    migration.failureReason = "Remote migration start outcome is unknown";
  } else {
    migration.state = "cancelled";
  }
}

async function settleRunFailure(
  error: unknown,
  options: GitHubToGhecOptions,
  migration: Migration,
  progress: RunProgress,
): Promise<Migration> {
  const holdReason = sourceExportHoldReason(error, migration, progress);
  if (holdReason) {
    migration.state = "reconciliation_required";
    progress.reason = holdReason;
  } else if (isMigrationRetirement(options.signal)) {
    // A reload retires the run; the import may continue on the target.
    migration.state = "reconciliation_required";
    progress.reason =
      "Server stopped while the import was running; check the target before restarting";
  } else if (options.signal?.aborted) {
    await settleOperatorCancel(options, migration, progress);
  } else if (progress.remoteStartMayHaveSucceeded || migration.githubMigrationId) {
    migration.state = "reconciliation_required";
    progress.reason = "GHEC import outcome is unknown; check the target before restarting";
  } else {
    migration.state = "failed";
    progress.reason = configIssueOf(error)?.text ?? progress.reason;
  }
  completeFailure(migration, progress.reason);
  if (migration.state === "failed") {
    options.emit({
      migrationId: migration.id,
      eventType: "failure",
      phase: "FAILED",
      payload: { error: migration.failureReason ?? undefined },
      createdAt: new Date().toISOString(),
    });
  }
  return migration;
}

/**
 * Clients for recovery. Request-scoped credentials do not survive a restart,
 * so recovery uses server credentials and only the saved TLS choice.
 */
function createRecoveryClients(
  migration: Migration,
  requestOptions: ReturnType<typeof tryParsePersistedRequestOptions>,
): GitHubClients {
  return dependencies.createClients({
    sourceApiUrl: migration.sourceApiUrl,
    noSslVerify: requestOptions?.noSslVerify,
    sourceAuth: dependencies.resolveSourceAuth(undefined, undefined, migration.sourceApiUrl),
    targetApiUrl: migration.targetApiUrl,
    targetAuth: dependencies.resolveTargetAuth(),
  });
}

/** The recorded identity of a recovered run, carrying no request-scoped credentials. */
function serverCredentialRequest(
  migration: Migration,
  emit: MigrationEventEmitter,
): GitHubToGhecOptions {
  return {
    sourceProvider: "github",
    sourceApiUrl: migration.sourceApiUrl,
    sourceRepo: `${migration.sourceOrg}/${migration.sourceRepo}`,
    targetProfileId: migration.targetProfileId,
    targetOrg: migration.targetOrg,
    targetRepo: migration.targetRepo,
    emit,
  };
}

async function settleRecoveryFailure(
  migration: Migration,
  emit: MigrationEventEmitter,
  signal: AbortSignal | undefined,
): Promise<Migration> {
  if (signal?.aborted && !isMigrationRetirement(signal)) {
    await cancelRemoteMigration(serverCredentialRequest(migration, emit), migration);
  } else {
    migration.state = "reconciliation_required";
  }
  completeFailure(
    migration,
    migration.state === "cancelled"
      ? "Migration cancelled"
      : "GHEC import outcome is unknown; check the target before restarting",
  );
  return migration;
}

export async function resumeGitHubToGhecMigration(
  migration: Migration,
  emit: MigrationEventEmitter,
  signal?: AbortSignal,
): Promise<Migration> {
  if (!migration.githubMigrationId) {
    throw new Error(`Cannot resume migration ${migration.id}: missing githubMigrationId`);
  }
  emitStep(
    emit,
    migration.id,
    `Reconnecting to in-flight migration ${migration.githubMigrationId}`,
  );
  try {
    const requestOptions = migration.requestOptions
      ? tryParsePersistedRequestOptions(migration.requestOptions)
      : null;
    const clients = createRecoveryClients(migration, requestOptions);
    const result = await dependencies.monitorGhecMigration(
      clients,
      migration,
      migration.githubMigrationId,
      emit,
      signal,
    );
    // Recovery monitors an accepted import only; source archival needs the
    // credentials of the original request.
    if (result.state === "succeeded" && requestOptions?.archiveSource) {
      emitStep(
        emit,
        migration.id,
        "Source archive was not attempted after recovery; archive the source repository manually if required",
        { operation: "source_archive", outcome: "not_attempted" },
      );
    }
    return result;
  } catch {
    return settleRecoveryFailure(migration, emit, signal);
  }
}
