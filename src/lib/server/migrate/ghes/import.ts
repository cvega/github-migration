import { rm } from "node:fs/promises";
import { z } from "zod";
import { mappingReviewMessage } from "$lib/migrate/batch-imports";
import { teamSlug } from "$lib/migrate/ghes-decisions";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration, Phase } from "$lib/migrate/types";
import { config } from "$lib/server/core/config";
import { getDb } from "$lib/server/core/db";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { createSingleClient } from "$lib/server/core/github";
import { isKnownFailure, KnownFailure } from "$lib/server/core/known-failure";
import { sleep } from "$lib/server/core/polling";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { assertExporterHostname, LoopbackSourceError } from "$lib/source/url";
import { getSourceProviderAdapter, supportsGroupedImports } from "$lib/source-provider";
import { beginApplianceAttempt } from "../database/ghes-slot";
import {
  clearStoppedGroupExport,
  excludedExportOwners,
  hasFreshExportCheckpoint,
  hasGroupedMappingCheckpoint,
  pauseGroupedMapping,
} from "../database/grouped-imports";
import { discoverIdentityMapping, listIdentityMappings } from "../database/identity-mappings";
import {
  clearReleasedSourceLock,
  deleteGhesImportJob,
  getGhesImportJobByMigrationId,
  updateGhesImportJobCheckpoint,
} from "../database/import-jobs";
import { getMigration, updateCheckpoint } from "../database/migrations";
import {
  type claimVerificationSend,
  holdsForVerification,
  readVerification,
  saveVerificationHold,
} from "../database/verification-hold";
import { type CheckedArchive, ExporterArchiveRefused } from "../exporters/archive-credential";
import { hashArchive } from "../exporters/docker";
import { ExporterSourceResolutionError } from "../exporters/source-host";
import {
  ExporterOwnershipError,
  type ExporterSourceProvider,
  type ExporterWorker,
  exporterFailureReason,
  refreshExporterArchive,
  submitExporterArchive,
} from "../exporters/worker";
import type { MigrationEventEmitter } from "../github/monitor";
import { activeMigrationRuns, type Claims, type PrepareRetryPolicy } from "../runs/active";
import { broadcastMigrationEvent } from "../runs/events";
import { isMigrationRetirement } from "../runs/retirement";
import { reportedKey, sourceIdentityText } from "../source-identity";
import { fetchMigrationTargetCounts, targetCountFailureReason } from "../target-counts";
import { archiveApprovals } from "./archive-approvals";
import {
  type ArchivedIdentity,
  admittedPeople,
  archiveIdentity,
  teamReview,
} from "./archive-identities";
import { inspectRepositoryArchive, UnreadableArchive } from "./archive-records";
import { checkArchiveUploadSpace } from "./archive-space";
import { grantArchiveDigest, recordMissingTeamGrants } from "./bitbucket-grants";
import { isActiveOrganizationOwner, matchesExportedTeam, readCreatedTeam } from "./created-team";
import { unconfirmedGitLabRole } from "./gitlab-roles";
import { checkGroupedArchive } from "./grouped-archive";
import {
  checkDecisions,
  checkGroupedExportBeforeUpload,
  claimedGroupMembers,
  groupedRepositories,
} from "./grouped-check";
import { AFTER_IMPORT_PHASES, type GhesImportJob, type GhesImportJobPhase } from "./job";
import {
  type ApprovedIdentities,
  type ApprovedIdentity,
  archiveDestinationRows,
  archiveMappingRecords,
  auditedRepositories,
  auditedRepository,
  buildGhesMigrationMap,
  checkGhesRows,
  confirmedTeams,
  type GhesCsvSource,
  type GhesPendingDecision,
  getGhesIdentityConflicts,
  getGhesPendingDecisions,
  gitlabArchiveBase,
  MalformedGhesRow,
  rejectedMappingRows,
  targetUrl,
  unconfirmedMappings,
} from "./mapping";
import { type GrantFetch, recordedGrants, restoreTeamGrants } from "./restore-team-grants";
import { applianceCommands } from "./runner";
import {
  ChangedArchiveUpload,
  type GhesCommandResult,
  GhesMigratorBusyError,
  GhesOutputEncodingError,
  type GhesSshClient,
  RejectedGhesMapRows,
} from "./ssh";

class ImportedIdentityUnconfirmed extends Error {
  constructor(guid: string, identity: string, detail: string, unlocking = false) {
    const state = unlocking ? "has an unconfirmed unlock" : "stays locked";
    super(`GHES import ${guid} ${state}. An administrator must check ${identity}: ${detail}.`);
  }
}

const EXPORT_POLL_INTERVAL_MS = 5_000;
const exportTimeoutMs = config.timeouts.ghesExportMs;

const RECOVERY_INSPECTION_TIMEOUT_MS = 45_000;
const EXPORTER_STOP_TIMEOUT_MS = 45_000;
// If a large archive takes longer to scan, use the supported GHES audit instead.
const LOCAL_MAPPING_TIMEOUT_MS = 5_000;
const MAX_MAPPING_PASSES = 3;
const TERMINAL_PHASES: readonly GhesImportJobPhase[] = [
  "failed",
  "cancelled",
  "reconciliation_required",
];
const RETIRED_REASON =
  "Server stopped while the migration was running; recovery resumes from the saved checkpoint";

function emitImportStep(
  emit: MigrationEventEmitter,
  migrationId: string,
  executorPhase: GhesImportJobPhase,
  message: string,
  phase: Phase | null = null,
): void {
  emit({
    migrationId,
    eventType: "step",
    phase,
    payload: { message, executorPhase },
    createdAt: new Date().toISOString(),
  });
}
export class GhesImportDiagnostic extends Error {}
class ExportFailedError extends GhesImportDiagnostic {}

/** At most this many names are kept with a stop; the count is always exact. */
const MAX_RECORDED_DECISIONS = 200;
/** At most this many names are written into the one-line failure reason. */
const MAX_REASON_DECISIONS = 5;

/**
 * A stop proven to come before any further map or import: every earlier
 * ghe-migrator call completed and nothing was imported. The mapping
 * checkpoint, the GUID and a source lock this run owns stay, so an explicit
 * restart re-reads the same prepared archive.
 */
abstract class KnownPreImportStop extends GhesImportDiagnostic {}

/**
 * At this stop the archive or conflict check has finished and no map or import
 * is in flight. The same prepared GUID can be checked again after approval.
 */
class IdentityDecisionsNeeded extends KnownPreImportStop {
  constructor(
    readonly guid: string,
    readonly decisions: readonly GhesPendingDecision[],
    host: string,
    organization: string,
    readonly reviewKeys?: ArchivedIdentity[],
  ) {
    const named = decisions
      .slice(0, MAX_REASON_DECISIONS)
      .map(({ kind, name, reserved, archiveRecord }) =>
        reserved
          ? `${name} is reserved on ${host}`
          : archiveRecord === "uncontested"
            ? `${name} has no approved mapping`
            : `${name} already exists ${kind === "team" ? `in ${organization}` : `on ${host}`}`,
      );
    const more = decisions.length - named.length;
    const count = `${decisions.length} decision${decisions.length === 1 ? "" : "s"} needed`;
    super(
      `${count} before GHES import ${guid}: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}. Nothing was imported. The prepared archive is kept on GHES.`,
    );
  }

  groupedReason(host: string) {
    return (["user", "team"] as const)
      .flatMap((kind) => {
        const names = this.decisions
          .filter((decision) => decision.kind === kind)
          .map((decision) => decision.name);
        return names.length
          ? [mappingReviewMessage(kind === "user" ? "people" : "teams", names, host)]
          : [];
      })
      .join(" ");
  }
}
/**
 * ghe-migrator output with a row whose compared fields would have to be
 * trimmed or cleaned to be used. The source URL is the exact mapping key, so
 * the row is refused, named by line, type and safe display only.
 */
class MalformedRowStop extends KnownPreImportStop {
  constructor(guid: string, malformed: MalformedGhesRow) {
    super(
      `GHES import ${guid} stopped at a malformed ghe-migrator ${malformed.row}. Nothing was imported. The prepared archive is kept on GHES.`,
    );
  }
}
/**
 * A conflicts or mapping-records read that completed but whose output is not
 * valid UTF-8. Replacing bytes would change the exact source URL keys, so
 * nothing from it is matched or recorded and no further map or import runs.
 */
class UnreadableOutputStop extends KnownPreImportStop {
  constructor(guid: string, error: GhesOutputEncodingError) {
    super(
      `GHES import ${guid} stopped: ${error.message}. Nothing was imported. The prepared archive is kept on GHES.`,
    );
  }
}
class ReconciliationRequiredError extends GhesImportDiagnostic {}
class ImportedOwnerUnconfirmed extends ReconciliationRequiredError {}
/** The admitted route no longer matches configuration; saved checkpoints stay exactly as they are. */
class RouteConfigurationChangedError extends ReconciliationRequiredError {}

export type GhesImportClient = Pick<
  GhesSshClient,
  | "connect"
  | "disconnect"
  | "remoteArchivePath"
  | "availableUploadBytes"
  | "uploadArchive"
  | "prepare"
  | "conflicts"
  | "mappingRecords"
  | "map"
  | "import"
  | "repositoryAudit"
  | "auditFailures"
  | "unlock"
  | "removeArchive"
> &
  Partial<Pick<GhesSshClient, "matchesArchive">>;

export interface ExporterGhesSourceAdapter {
  provider: ExporterSourceProvider;
  displayName: string;
  getConfig(profileId: string, sourceApiUrl: string): GhesTargetConnectionConfig;
  assertSource(migration: Migration): void;
  createWorker(config: GhesTargetConnectionConfig): ExporterWorker;
  createSshClient(config: GhesTargetConnectionConfig): GhesImportClient;
  verifyTargetUser?(config: GhesTargetConnectionConfig, login: string): Promise<void>;
  grantFetch?: GrantFetch;
  readCreatedTeam?: typeof readCreatedTeam;
  targetTeamExists?(
    config: GhesTargetConnectionConfig,
    org: string,
    slug: string,
  ): Promise<boolean>;
  /** Bitbucket Cloud resolves unapproved teams through the subsequent conflict pass. */
  conflictBasedCloudTeams?: boolean;
  localMappingRecords?(archivePath: string, signal?: AbortSignal): Promise<string>;
  readImportedRepository?: typeof readImportedRepository;
  fetchTargetCounts?: typeof fetchMigrationTargetCounts;
  sourceWasLocked?(migration: Migration, signal?: AbortSignal): Promise<boolean>;
  unlockSource?(migration: Migration): Promise<void>;
  wait(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export interface GhesMigrationOptions {
  claims?: Claims;
  verification?: (
    config: GhesTargetConnectionConfig,
    send: boolean,
    currentConfig: () => GhesTargetConnectionConfig,
  ) => ReturnType<typeof claimVerificationSend>;
  prepareRetry?: PrepareRetryPolicy;
  id?: string;
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
  sourceProvider?: Migration["sourceProvider"];
}

/** What settlement and cleanup need, whether or not the import got started. */
interface ImportRun {
  prepareRetry?: PrepareRetryPolicy;
  migration: Migration;
  source: ExporterGhesSourceAdapter;
  emit: MigrationEventEmitter;
  signal: AbortSignal | undefined;
  recovering: boolean;
  worker: ExporterWorker | null;
  ssh: GhesImportClient | null;
  sourceUnlockRequired: boolean;
}

/** A run whose target configuration and source were validated. */
interface StartedImport extends ImportRun {
  leaderSignal?: AbortSignal;
  reviewStop?: ReturnType<typeof beginApplianceAttempt>["reviewStop"];
  importAcknowledged?: boolean;
  config: GhesTargetConnectionConfig;
  checkedArchive?: CheckedArchive;
  archived: Record<"user" | "team", Set<unknown>>;
  exportedTeams: Map<unknown, unknown>;
  organizationLogins: Map<unknown, string | null>;
  approvedUsers?: ReturnType<typeof approvedMappings>;
  verificationMappingSha256?: string;
  teamBindings: Map<string, ApprovedIdentity>;
  sharedSourceWebUrl?: string;
  archiveRows?: ReturnType<typeof archiveDestinationRows>;
  worker: ExporterWorker;
}

interface Appliance {
  attempt: string;
  commands: ReturnType<typeof applianceCommands>;
  preparedGuid?: string;
  ownsUpload: ReturnType<typeof beginApplianceAttempt>["ownsUpload"];
  ssh: GhesImportClient;
  remoteArchivePath: string;
}

function announce(
  run: ImportRun,
  executorPhase: GhesImportJobPhase,
  message: string,
  phase: Phase | null = null,
): void {
  emitImportStep(run.emit, run.migration.id, executorPhase, message, phase);
}

function settled(
  migration: Migration,
  state: Migration["state"],
  failureReason: string | null = null,
): Migration {
  return {
    ...migration,
    state,
    failureReason,
    completedAt: new Date().toISOString(),
    elapsedSeconds: Math.max(0, (Date.now() - Date.parse(migration.startedAt)) / 1_000),
  };
}

/**
 * The checkpoint a phase just wrote. A missing row settles as an unclassified
 * failure, the same outcome the import had before this re-read was typed.
 */
function reloadJob(migrationId: string): GhesImportJob {
  const job = getGhesImportJobByMigrationId(migrationId);
  if (!job) throw new TypeError("GHES import checkpoint is missing");
  return job;
}

function rethrowOwnershipError(error: unknown): void {
  if (error instanceof ExporterOwnershipError) throw error;
}

async function removeExporter(worker: ExporterWorker, containerId: string, migrationId: string) {
  try {
    await worker.cleanup?.(containerId, migrationId);
  } catch (error) {
    rethrowOwnershipError(error);
    throw new ReconciliationRequiredError(
      "Local exporter cleanup is unconfirmed. Check the exporter container before confirming a restart.",
    );
  }
}

// ── Opening the checkpoint ─────────────────────────────────────────────────

/**
 * Validates the admitted target and source before any cleanup or exporter call.
 * With a saved checkpoint, a missing or changed route needs review: the exporter
 * may still be running or holding the source lock, so nothing is failed or discarded.
 */
function startImport(run: ImportRun): StartedImport {
  let config: GhesTargetConnectionConfig;
  try {
    config = run.source.getConfig(run.migration.targetProfileId, run.migration.sourceApiUrl);
    if (config.profile.apiUrl !== run.migration.targetApiUrl) {
      throw new ReconciliationRequiredError("Configured GHES target URL changed after submission");
    }
    assertExporterHostname(new URL(run.migration.sourceApiUrl));
    run.source.assertSource(run.migration);
  } catch (error) {
    const saved = getGhesImportJobByMigrationId(run.migration.id);
    if (!saved || (TERMINAL_PHASES.includes(saved.phase) && !saved.ghesImportId)) throw error;
    throw new RouteConfigurationChangedError(
      error instanceof GhesImportDiagnostic
        ? `${error.message}; the saved checkpoint is kept for review`
        : "The configured GHES target or source is unavailable; the saved checkpoint is kept for review",
    );
  }
  const worker = run.source.createWorker(config);
  return Object.assign(run, {
    config,
    worker,
    archived: { user: new Set<unknown>(), team: new Set<unknown>() },
    exportedTeams: new Map(),
    organizationLogins: new Map(),
    teamBindings: new Map<string, ApprovedIdentity>(),
  });
}

/** Whether a saved checkpoint is discarded so the import starts again from a new export. */
function restartsFromExport(job: GhesImportJob, recovering: boolean): boolean {
  return job.phase === "pending" || (!recovering && TERMINAL_PHASES.includes(job.phase));
}

async function removePriorExportFiles(run: StartedImport, job: GhesImportJob): Promise<void> {
  if (job.exporterJobId) await removeExporter(run.worker, job.exporterJobId, job.migrationId);
  if (job.archivePath) await rm(job.archivePath, { force: true }).catch(() => {});
}

/** The saved checkpoint to continue from, or a new one after submitting the export. */
async function openImportJob(run: StartedImport): Promise<GhesImportJob> {
  const saved = getGhesImportJobByMigrationId(run.migration.id);
  run.sourceUnlockRequired = Boolean(run.source.unlockSource && saved?.sourceWasArchived === false);
  if (saved?.phase === "succeeded") return saved;
  if (saved?.ghesImportId && TERMINAL_PHASES.includes(saved.phase)) {
    throw new ReconciliationRequiredError(
      `Legacy GHES job ${saved.ghesImportId} has no reliable import phase; inspect the GUID on GHES. Do not submit another import.`,
    );
  }
  if (saved && !restartsFromExport(saved, run.recovering)) return saved;
  if (saved) await removePriorExportFiles(run, saved);
  return exportSource(run, saved);
}

async function exportSource(
  run: StartedImport,
  previous: GhesImportJob | null,
  members?: Migration[],
): Promise<GhesImportJob> {
  updateCheckpoint(run.migration.id, "source_export", { authMode: "env-pat" });
  const sourceHostOverride = await run.worker.resolveSourceHost?.(run.migration.sourceApiUrl);
  const sourceWasLocked = members
    ? null
    : (previous?.sourceWasArchived ??
      (await run.source.sourceWasLocked?.(run.migration, run.signal)) ??
      null);
  run.sourceUnlockRequired = Boolean(run.source.unlockSource && sourceWasLocked === false);
  announce(
    run,
    "exporting",
    `Starting ${run.source.displayName} export${sourceWasLocked === false ? " with source lock" : ""}`,
    "EXPORTING",
  );
  return submitExporterArchive(
    run.migration,
    run.worker,
    run.signal,
    sourceWasLocked,
    sourceHostOverride,
    previous,
    members?.slice(1).map((m) => `${m.sourceOrg}/${m.sourceRepo}`),
  );
}

/** Refuses checkpoints whose remote outcome is unknown; an explicit restart may redo mapping. */
function resolveResumePoint(run: StartedImport, job: GhesImportJob): GhesImportJob {
  if (job.phase === "mapping" && !run.recovering && job.ghesImportId) {
    // An explicitly authorized restart may re-read conflicts for this GUID, before import.
    updateGhesImportJobCheckpoint(job.id, "preparing");
    return { ...job, phase: "preparing" };
  }
  if (job.phase === "mapping" || job.phase === "importing") {
    throw new ReconciliationRequiredError(
      `Unresolved checkpoint for ambiguous ghe-migrator ${job.phase} operation`,
    );
  }
  if (job.phase === "preparing" && !job.ghesImportId) {
    throw new ReconciliationRequiredError("The ghe-migrator prepare outcome was not recorded");
  }
  return job;
}

// ── Waiting for the exporter ───────────────────────────────────────────────

interface ExportDeadline {
  /** Aborted by the caller's signal or by the deadline. */
  signal: AbortSignal;
  timeout: AbortController;
  /** Recovery after the deadline: inspect once instead of polling. */
  inspectOnly: boolean;
  dispose(): void;
}

function exportDeadline(createdAt: string, run: ImportRun): ExportDeadline {
  const remaining = Date.parse(createdAt) + exportTimeoutMs() - Date.now();
  const timeout = new AbortController();
  // A completed archive may have been waiting for inspection throughout an outage.
  const inspectOnly = run.recovering && remaining <= 0;
  const timer = setTimeout(
    () => timeout.abort(),
    inspectOnly ? RECOVERY_INSPECTION_TIMEOUT_MS : Math.max(0, remaining),
  );
  const signal = run.signal ? AbortSignal.any([run.signal, timeout.signal]) : timeout.signal;
  if (remaining <= 0 && !inspectOnly) timeout.abort();
  return { signal, timeout, inspectOnly, dispose: () => clearTimeout(timer) };
}

async function inspectExporter(
  run: StartedImport,
  job: GhesImportJob,
  deadline: ExportDeadline,
): Promise<GhesImportJob> {
  try {
    return await refreshExporterArchive(job, run.worker, deadline.signal, () => {
      // The owned container exited successfully. Its timer no longer governs local reads.
      deadline.signal.throwIfAborted();
      deadline.dispose();
      return run.signal;
    });
  } catch (error) {
    rethrowOwnershipError(error);
    run.signal?.throwIfAborted();
    if (deadline.inspectOnly)
      throw new ReconciliationRequiredError(
        "Expired exporter status is unconfirmed. Check the container and archive before confirming a restart.",
      );
    throw error;
  }
}

async function pollExporter(
  run: StartedImport,
  saved: GhesImportJob,
  deadline: ExportDeadline,
): Promise<GhesImportJob> {
  let job = saved;
  while (job.phase === "exporting") {
    deadline.signal.throwIfAborted();
    job = await inspectExporter(run, job, deadline);
    if (job.phase === "failed") {
      throw new ExportFailedError(
        `${run.source.displayName} export failed: ${exporterFailureReason(job.failureReason)}`,
      );
    }
    if (job.phase === "cancelled") {
      throw new DOMException(`${run.source.displayName} export cancelled`, "AbortError");
    }
    if (job.phase === "exporting") {
      if (deadline.inspectOnly) {
        deadline.timeout.abort();
        deadline.signal.throwIfAborted();
      }
      await run.source.wait(EXPORT_POLL_INTERVAL_MS, deadline.signal);
    }
  }
  return job;
}

/** The error to settle with after polling stopped; a passed deadline also stops the exporter. */
async function exportInterruption(
  run: StartedImport,
  containerId: string,
  deadline: ExportDeadline,
  error: unknown,
): Promise<unknown> {
  if (error instanceof ReconciliationRequiredError || error instanceof ExporterOwnershipError)
    return error;
  run.signal?.throwIfAborted();
  if (!deadline.timeout.signal.aborted) {
    await removeExporter(run.worker, containerId, run.migration.id);
    return error;
  }
  await run.worker
    .cancel(containerId, run.migration.id, AbortSignal.timeout(EXPORTER_STOP_TIMEOUT_MS))
    .catch(rethrowOwnershipError);
  await removeExporter(run.worker, containerId, run.migration.id);
  return new ExportFailedError("GHES exporter timed out");
}

async function releaseExporter(run: StartedImport, job: GhesImportJob): Promise<void> {
  if (job.phase !== "archive_ready" || !job.archivePath || !job.archiveSha256) {
    throw new Error(`Unexpected GHES import phase '${job.phase}' after export`);
  }
  const exporterJobId = job.exporterJobId;
  if (!exporterJobId)
    throw new ReconciliationRequiredError("Exporter container identifier is missing");
  announce(
    run,
    "archive_ready",
    `${run.source.displayName} archive ready (${job.archiveSha256.slice(0, 12)})`,
    "EXPORTING",
  );
  await removeExporter(run.worker, exporterJobId, run.migration.id);
}

async function awaitArchive(run: StartedImport, shared = false): Promise<GhesImportJob> {
  const saved = getGhesImportJobByMigrationId(run.migration.id);
  if (!saved?.exporterJobId) {
    throw new ReconciliationRequiredError("Exporter container identifier is missing");
  }
  const containerId = saved.exporterJobId;
  const deadline = exportDeadline(saved.createdAt, run);
  let job: GhesImportJob;
  try {
    job = await pollExporter(run, saved, deadline);
  } catch (error) {
    if (shared) {
      // Shared settlement checks ownership and confirms cleanup before releasing the checkpoint.
      if (
        deadline.timeout.signal.aborted &&
        !(error instanceof ExporterOwnershipError) &&
        !(error instanceof ReconciliationRequiredError)
      )
        throw new ExportFailedError("GHES exporter timed out");
      throw error;
    }
    throw await exportInterruption(run, containerId, deadline, error);
  } finally {
    deadline.dispose();
  }
  return job;
}

// ── Appliance phases ───────────────────────────────────────────────────────

async function connectAppliance(run: StartedImport, job: GhesImportJob): Promise<Appliance> {
  const { attempt, reviewStop, ownsUpload } = beginApplianceAttempt(
    run.migration,
    job.id,
    run.leaderSignal ?? run.signal,
  );
  run.reviewStop = reviewStop;
  const ssh = run.source.createSshClient(run.config);
  const commands = applianceCommands(ssh, run.config, job.id, attempt, run.signal);
  run.ssh = ssh;
  await ssh.connect(run.signal);
  return {
    attempt,
    commands,
    ssh,
    ownsUpload,
    remoteArchivePath: ssh.remoteArchivePath(job.archivePath!),
  };
}

async function scanBeforeUpload(run: StartedImport, job: GhesImportJob) {
  try {
    run.checkedArchive = await run.worker.scanArchive?.(job.archivePath!, run.signal);
    if (run.checkedArchive && run.checkedArchive.sha256 !== job.archiveSha256)
      throw new ExporterArchiveRefused();
  } catch (error) {
    // Recovery may follow an earlier, interrupted SCP to this appliance.
    if (job.phase === "transferring") throw new SavedArchiveReview();
    throw error;
  }
}

async function transferArchive(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
  archivePath: string,
  allowUpload?: () => boolean,
): Promise<boolean> {
  const { sourceOrg, sourceRepo } = run.migration;
  await checkArchiveUploadSpace(
    archivePath,
    `${sourceOrg}/${sourceRepo}`,
    run.config.profile.webUrl,
    appliance.ssh,
  );
  run.signal?.throwIfAborted();
  if (allowUpload && !allowUpload()) return false;
  updateGhesImportJobCheckpoint(job.id, "transferring");
  announce(run, "transferring", "Transferring archive to GHES with SCP");
  const planned = getDb()
    .query("SELECT 1 FROM ghes_import_jobs WHERE id = ? AND missing_team_grants IS NOT NULL")
    .get(job.id);
  const sha = planned ? job.archiveSha256! : undefined;
  appliance.remoteArchivePath = await appliance.ssh.uploadArchive(
    archivePath,
    run.signal,
    sha,
    run.checkedArchive,
  );
  return true;
}

const PREPARE_DELAYS_MS = [5000, 10000, 20000, 40000];
class RejectedPrepare extends GhesImportDiagnostic {}
class SupersededUpload extends Error {}

// Only the native guard proves this invocation did not dispatch. Keep the
// preparing checkpoint throughout the wait so a crash never replays prepare.
async function prepareUploadedArchive(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
) {
  const { ssh, remoteArchivePath } = appliance;
  for (let retry = 0; ; retry++) {
    try {
      return await appliance.commands.prepare(remoteArchivePath);
    } catch (error) {
      if (!(error instanceof GhesMigratorBusyError)) throw error;
    }
    const delay = PREPARE_DELAYS_MS[retry];
    if (!run.prepareRetry)
      throw new RejectedPrepare(
        "GHES was busy and rejected prepare. Ask an administrator to check the retained upload.",
      );
    if (!delay)
      throw new RejectedPrepare(
        `GHES was busy and rejected all ${retry + 1} attempts to prepare the archive. Nothing was imported. Ask an administrator to check the retained upload before starting again.`,
      );
    let verified = false;
    try {
      run.signal?.throwIfAborted();
      announce(
        run,
        "preparing",
        `GHES is busy. Retrying prepare in ${delay / 1000} seconds (retry ${retry + 1} of ${PREPARE_DELAYS_MS.length}).`,
      );
      await run.source.wait(delay, run.signal);
      run.signal?.throwIfAborted();
      verified =
        !!job.archiveSha256 &&
        !!(await ssh.matchesArchive?.(remoteArchivePath, job.archiveSha256)) &&
        run.prepareRetry.authorized();
    } catch {
      // No prepare in flight. A failed read or denied grant cannot authorize a retry.
    }
    if (
      !run.prepareRetry.ownsClaim() ||
      !job.archivePath ||
      !job.archiveSha256 ||
      !appliance.ownsUpload(job.archivePath, job.archiveSha256)
    )
      throw new SupersededUpload();
    if (!verified || run.signal?.aborted)
      throw new RejectedPrepare(
        run.signal?.aborted
          ? "Cancelled while GHES was busy. Nothing was imported. The upload was retained."
          : "GHES rejected prepare as busy. Could not verify the upload or authorization for retry. Ask an administrator to check the retained upload.",
      );
  }
}

async function prepareImport(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
): Promise<GhesImportJob> {
  updateGhesImportJobCheckpoint(job.id, "preparing");
  announce(run, "preparing", "Preparing archive on GHES");
  const guid = await prepareUploadedArchive(run, appliance, job);
  updateGhesImportJobCheckpoint(job.id, "preparing", { ghesImportId: guid });
  if (!run.recovering) appliance.preparedGuid = guid;
  run.signal?.throwIfAborted();
  return reloadJob(run.migration.id);
}

function approvedMappings(migration: Migration, kind: string, publicBase?: string) {
  const approvals = new Map<string, ApprovedIdentity & { assigned?: boolean }>();
  if (kind === `ghe-migrator:${migration.sourceProvider}`) {
    for (const [source, decision] of admittedPeople(migration))
      approvals.set(source, { ...decision, decision: "map" });
  }
  const origin = new URL(migration.sourceApiUrl).origin;
  for (const mapping of listIdentityMappings(migration.targetApiUrl, migration.targetOrg, origin)) {
    if (mapping.status === "approved" && mapping.sourceKind === kind && mapping.targetLogin)
      approvals.set(mapping.sourceIdentity, {
        target: mapping.targetLogin,
        decision: mapping.decision,
      });
  }
  return {
    delegated: Array.from(approvals.values()).some((p) => p.assigned),
    byKey: approvals,
    get(raw: string) {
      const key = reportedKey(kind, migration.sourceApiUrl, raw, publicBase);
      return key ? approvals.get(key) : undefined;
    },
  };
}

/**
 * The stdout of a completed exact read; undecodable output ends the run as a
 * known stop. A cancellation that arrived meanwhile wins, as it does over a
 * malformed row, which is checked only after the abort check.
 */
async function exactOutput(
  run: StartedImport,
  guid: string,
  read: Promise<GhesCommandResult>,
): Promise<string> {
  try {
    return (await read).stdout;
  } catch (error) {
    if (!(error instanceof GhesOutputEncodingError)) throw error;
    run.signal?.throwIfAborted();
    throw new UnreadableOutputStop(guid, error);
  }
}

async function readMappingRecords(
  run: StartedImport,
  appliance: Appliance,
  archivePath: string,
  guid: string,
): Promise<string> {
  const readLocal = run.source.localMappingRecords?.bind(run.source);
  const archive = archiveApprovals(run.migration);
  if (
    archive?.people.size &&
    (await hashArchive(archivePath, run.signal)) !== archive.job.archiveSha256
  )
    throw new SavedArchiveReview();
  // A local record reader cannot rule out a team added during prepare.
  const delegated =
    archive?.people.size ||
    tryParsePersistedRequestOptions(run.migration.requestOptions)?.assignedPeople?.length;
  if (!readLocal || run.sharedSourceWebUrl || delegated)
    return exactOutput(run, guid, appliance.ssh.mappingRecords(guid, true));
  const start = performance.now();
  try {
    const timeout = AbortSignal.timeout(LOCAL_MAPPING_TIMEOUT_MS);
    const signal = run.signal ? AbortSignal.any([timeout, run.signal]) : timeout;
    const records = await readLocal(archivePath, signal);
    announce(
      run,
      "mapping",
      `Read source identities from this repository's local archive in ${Math.round(performance.now() - start)} ms`,
    );
    return records;
  } catch (error) {
    run.signal?.throwIfAborted();
    announce(
      run,
      "mapping",
      safeErrorReason(error, "Using GHES mapping audit: archive metadata unavailable"),
    );
    return exactOutput(run, guid, appliance.ssh.mappingRecords(guid, true));
  }
}

function statusOf(error: unknown): unknown {
  return error instanceof Error && "status" in error ? error.status : undefined;
}

function confirmsSuspension(
  data: { login: string; type: string; suspended_at?: unknown },
  login: string,
) {
  return (
    data.login.toLowerCase() === login.toLowerCase() &&
    data.type === "User" &&
    typeof data.suspended_at === "string" &&
    data.suspended_at.length > 0
  );
}

/** GHES user lookups for decision targets, with one site-administrator client per run. */
function targetLookups(run: StartedImport) {
  let client: ReturnType<typeof createSingleClient> | undefined;
  const github = () =>
    (client ??= createSingleClient(
      { token: run.config.siteAdminToken },
      run.config.profile.apiUrl,
    ));
  return {
    async isSuspended(login: string) {
      const { data } = await github().users.getByUsername({
        username: login,
        request: { signal: run.signal, retries: 0 },
      });
      return confirmsSuspension(data, login);
    },
    async verifyUser(login: string, requireSuspended?: boolean): Promise<void> {
      if (run.source.verifyTargetUser) return run.source.verifyTargetUser(run.config, login);
      const { data } = await github().users.getByUsername({ username: login });
      if (requireSuspended && !confirmsSuspension(data, login))
        throw new PreImportReview(
          "GHES no longer confirms the suspended account selected at launch. Check the account or approve a different mapping before continuing.",
        );
      if (data.type === "Organization")
        throw new Error(`@${login} is an organization. Choose a GHES user.`);
    },
    /** Only a 404 proves a team slug is free; any other failure stops the run as it would before. */
    async teamExists(slug: string): Promise<boolean> {
      const org = run.migration.targetOrg;
      if (run.source.targetTeamExists) return run.source.targetTeamExists(run.config, org, slug);
      try {
        await github().teams.getByName({ org, team_slug: slug });
        return true;
      } catch (error) {
        if (statusOf(error) === 404) return false;
        throw error;
      }
    },
  };
}

class PreImportReview extends KnownPreImportStop {}
class PreparedReview extends PreImportReview {}

class MappingAuditStop extends PreparedReview {
  constructor(guid: string, names: string[]) {
    const first = names.slice(0, MAX_REASON_DECISIONS);
    const more = names.length - first.length;
    super(
      `GHES import ${guid} could not confirm mappings for ${first.join(", ")}${more ? ` and ${more} more` : ""}. Nothing was imported. The prepared archive is kept on GHES.`,
    );
  }
}

class TeamCreateCollision extends KnownPreImportStop {}

/** Project-qualified source URLs can resolve to the same saved team decision. */
function bindTeams(
  run: StartedImport,
  reported: ReadonlySet<string>,
  approvals: ApprovedIdentities,
) {
  const destinations = new Map<string, ApprovedIdentity>();
  for (const source of reported) {
    const approved = approvals.get(source);
    if (approved) run.teamBindings.set(source, approved);
  }
  for (const binding of run.teamBindings.values()) {
    const slug = binding.target.toLowerCase();
    const prior = destinations.get(slug);
    if (prior && (prior.decision === "create" || binding.decision === "create"))
      throw new TeamCreateCollision(
        `Multiple archived teams target ${run.migration.targetOrg}/${binding.target} for creation. Choose an existing team for merge before continuing. Nothing was imported.`,
      );
    destinations.set(slug, binding);
  }
}

/** Existing user accounts and available team slugs must match the approved decisions. */
function decisionVerifier(
  run: StartedImport,
  users: ApprovedIdentities,
  teams: ApprovedIdentities,
  publicBase?: string,
) {
  const lookups = targetLookups(run);
  const checked = new Map<string, boolean>();
  return async (
    reported: ReadonlySet<string>,
    kind: "user" | "team",
  ): Promise<GhesPendingDecision[]> => {
    if (kind === "team") bindTeams(run, reported, teams);
    const taken: GhesPendingDecision[] = [];
    for (const identity of reported) {
      const decision = (kind === "user" ? users : teams).get(identity);
      if (!decision || (kind === "team" && decision.decision !== "create")) continue;
      const key = `${kind}\0${decision.decision}\0${!!decision.requireSuspended}\0${decision.target.toLowerCase()}`;
      if (!checked.has(key)) {
        if (decision.decision === "map")
          await lookups.verifyUser(decision.target, decision.requireSuspended);
        checked.set(
          key,
          decision.decision !== "map" && (await lookups.teamExists(decision.target)),
        );
      }
      if (checked.get(key))
        taken.push({
          kind,
          sourceIdentity: reportedKey(
            `ghe-migrator:${run.migration.sourceProvider}${kind === "team" ? ":team" : ""}`,
            run.migration.sourceApiUrl,
            identity,
            publicBase,
          ),
          name: decision.target,
        });
    }
    return taken;
  };
}

/**
 * Ends the run before any further map or import when a reported user or
 * team has no approved decision. Every earlier ghe-migrator call completed, so
 * this is a known outcome; the step event carries the names for the detail page.
 */
function stopForMissingDecisions(
  run: StartedImport,
  guid: string,
  pending: readonly GhesPendingDecision[],
  reviewKeys?: () => ArchivedIdentity[] | undefined,
): void {
  if (pending.length === 0) return;
  const { targetApiUrl, targetOrg, sourceProvider } = run.migration;
  for (const { kind, sourceIdentity } of pending) {
    if (sourceIdentity === null) continue;
    const sourceKind = `ghe-migrator:${sourceProvider}${kind === "team" ? ":team" : ""}`;
    discoverIdentityMapping(targetApiUrl, targetOrg, sourceKind, sourceIdentity);
  }
  const count = pending.length;
  run.emit({
    migrationId: run.migration.id,
    eventType: "step",
    phase: null,
    payload: {
      message: `${count} name${count === 1 ? "" : "s"} need${count === 1 ? "s" : ""} a mapping decision`,
      executorPhase: "mapping",
      identityDecisions: {
        count,
        names: pending
          .slice(0, MAX_RECORDED_DECISIONS)
          .map(({ kind, name, reserved }) => ({ kind, name, ...(reserved ? { reserved } : {}) })),
      },
    },
    createdAt: new Date().toISOString(),
  });
  const host = new URL(run.config.profile.webUrl).host;
  const stop = new IdentityDecisionsNeeded(
    guid,
    pending,
    host,
    run.migration.targetOrg,
    reviewKeys?.(),
  );
  run.reviewStop?.(guid, "mapping_decision");
  throw stop;
}

/** Stops on ghe-migrator output that could be used only by rewriting a compared field. */
function requireExactRows(run: StartedImport, guid: string, csv: string, source: GhesCsvSource) {
  try {
    checkGhesRows(csv, source, `ghe-migrator:${run.migration.sourceProvider}`);
  } catch (error) {
    throw error instanceof MalformedGhesRow ? new MalformedRowStop(guid, error) : error;
  }
}

/** The storable keys of every user either CSV reports. */
function reportedIdentities(
  conflicts: string,
  records: string,
  kind: "user" | "team",
): Set<string> {
  return new Set([
    ...getGhesIdentityConflicts(conflicts, kind),
    ...getGhesIdentityConflicts(records, kind),
  ]);
}

function mapCancellationGrace(run: StartedImport) {
  if (isMigrationRetirement(run.signal)) return;
  try {
    if (getMigration(run.migration.id)?.state === "cancelling")
      return activeMigrationRuns.retirementSignal;
  } catch {
    // An unreadable cancellation claim cannot justify waiting on an aborted command.
  }
}

/** Applies one mapping CSV and returns the conflicts GHES reports afterwards. */
async function applyMappingPass(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
  guid: string,
  mapping: string,
  name: ReturnType<typeof mappingDecisions>["name"],
): Promise<string> {
  updateGhesImportJobCheckpoint(job.id, "mapping");
  announce(run, "mapping", "Applying mappings on GHES for this repository's import");
  const fresh = appliance.preparedGuid === guid;
  try {
    await appliance.commands.map(
      guid,
      mapping,
      fresh ? () => mapCancellationGrace(run) : undefined,
    );
  } catch (error) {
    run.signal?.throwIfAborted();
    if (!(error instanceof RejectedGhesMapRows)) throw error;
    const stop = new MappingAuditStop(guid, rejectedMappingRows(error.rowNumbers, mapping, name));
    run.reviewStop?.(guid, "map_rejected");
    throw stop;
  }
  // A resolved map confirms exit and channel closure. Nominate only when stopping
  // here, so no subsequent command can inherit this evidence.
  if (run.signal?.aborted) {
    if (fresh && !isMigrationRetirement(run.signal)) run.reviewStop?.(guid, "cancelled_after_map");
    run.signal.throwIfAborted();
  }
  announce(run, "mapping", "Checking GHES for remaining conflicts");
  const conflicts = await exactOutput(run, guid, appliance.ssh.conflicts(guid));
  run.signal?.throwIfAborted();
  requireExactRows(run, guid, conflicts, "conflicts");
  return conflicts;
}

function mappingDecisions(run: StartedImport, records: string) {
  const sourceKind = `ghe-migrator:${run.migration.sourceProvider}`;
  const { sourceOrg, sourceRepo, sourceApiUrl } = run.migration;
  const route = getSourceProviderAdapter(run.source.provider).ghes;
  const publicBase =
    route.identityOrigin === "repository"
      ? (run.sharedSourceWebUrl ?? gitlabArchiveBase(records, sourceOrg, sourceRepo))
      : undefined;
  const users = approvedMappings(run.migration, sourceKind, publicBase);
  run.approvedUsers = users;
  const teams = approvedMappings(run.migration, `${sourceKind}:team`, publicBase);
  return {
    users,
    teams,
    name(row: { model_name: string; source_url: string }) {
      const kind = row.model_name;
      if (kind !== "user" && kind !== "team") {
        const destination = run.archiveRows?.find(
          (bound) => bound.model_name === kind && bound.source_url === row.source_url,
        );
        return destination
          ? `${kind} ${new URL(destination.target_url).pathname.slice(1)}`
          : "mapping row";
      }
      const type = sourceKind + (kind === "team" ? ":team" : "");
      const key = reportedKey(type, sourceApiUrl, row.source_url, publicBase);
      return `${kind} ${sourceIdentityText(type, key ?? "")}`;
    },
    archiveRecords: archiveMappingRecords(
      records,
      run.source.conflictBasedCloudTeams ? teams : undefined,
    ),
    verifyDecisions: decisionVerifier(run, users, teams, publicBase),
    checkMissing(guid: string, conflicts: string, currentRecords: string) {
      if (
        users.delegated &&
        (run.archived.team.size || reportedIdentities(conflicts, records, "team").size)
      ) {
        run.reviewStop?.(guid, "mapping_decision");
        throw new PreparedReview(teamReview);
      }
      const pending = getGhesPendingDecisions(
        conflicts,
        currentRecords,
        users,
        teams,
        sourceKind,
        sourceApiUrl,
        publicBase,
      );
      stopForMissingDecisions(run, guid, pending, () => reviewKeys(run, conflicts, records));
    },
  };
}

function reviewKeys(run: StartedImport, conflicts: string, audit: string) {
  if (!run.sharedSourceWebUrl) return undefined;
  const base = run.sharedSourceWebUrl;
  return (["user", "team"] as const).flatMap((kind) =>
    [...new Set([...run.archived[kind], ...reportedIdentities(conflicts, audit, kind)])].map(
      (url) => archiveIdentity(run.migration, base, kind, url),
    ),
  );
}

/**
 * Apply approved archive mappings first. Each pass may reveal new conflicts, so passes repeat until
 * none remain, a mapping repeats, or the pass limit is reached.
 */
async function applyMappings(
  run: StartedImport,
  appliance: Appliance,
  archivePath: string,
  guid: string,
  job: GhesImportJob,
): Promise<void> {
  announce(run, "mapping", "Generating and applying GHES mappings");
  let conflicts = run.sharedSourceWebUrl
    ? await exactOutput(run, guid, appliance.ssh.conflicts(guid))
    : "";
  const audit = await readMappingRecords(run, appliance, archivePath, guid);
  run.signal?.throwIfAborted();
  requireExactRows(run, guid, conflicts, "conflicts");
  requireExactRows(run, guid, audit, "mapping records");
  const { users, teams, checkMissing, verifyDecisions, archiveRecords, name } = mappingDecisions(
    run,
    audit,
  );
  let records = archiveRecords;
  const applied = new Set<string>();
  let previousConflicts: string | undefined;
  for (;;) {
    checkMissing(guid, conflicts, records);
    const taken = [];
    for (const kind of ["user", "team"] as const)
      taken.push(...(await verifyDecisions(reportedIdentities(conflicts, records, kind), kind)));
    run.signal?.throwIfAborted();
    stopForMissingDecisions(run, guid, taken);
    const mapping = buildGhesMigrationMap(
      conflicts,
      records,
      run.config.profile.webUrl,
      run.migration.targetOrg,
      run.migration.targetRepo,
      users,
      teams,
      run.archiveRows && { rows: run.archiveRows, firstPass: applied.size === 0 },
    );
    if (!mapping) break;
    if (
      applied.size >= (run.sharedSourceWebUrl ? 1 : MAX_MAPPING_PASSES) ||
      applied.has(mapping) ||
      conflicts === previousConflicts
    ) {
      run.reviewStop?.(guid, "conflicts");
      throw new GhesImportDiagnostic(
        "GHES conflicts remain after applying target mappings; resolve them before importing",
      );
    }
    if (applied.size > 0)
      announce(run, "mapping", "Resolving conflicts revealed by GHES target mappings");
    applied.add(mapping);
    previousConflicts = conflicts;
    conflicts = await applyMappingPass(run, appliance, job, guid, mapping, name);
    records = "";
  }
  await confirmPreparedMappings(run, appliance, guid, applied, name);
}

const exportedTeamOwner = z.object({ name: z.string(), organization: z.string() });

async function confirmPreparedMappings(
  run: StartedImport,
  appliance: Appliance,
  guid: string,
  applied: Set<string>,
  name: ReturnType<typeof mappingDecisions>["name"],
) {
  const creates = [...run.teamBindings]
    .filter(([, binding]) => binding.decision === "create")
    .flatMap(([source_url, binding]) => {
      const team = exportedTeamOwner.safeParse(run.exportedTeams.get(source_url));
      const login = team.success && run.organizationLogins.get(team.data.organization);
      const identity = { model_name: "team", source_url };
      if (!login || teamSlug(team.data.name) !== binding.target) {
        run.reviewStop?.(guid, "mapping_decision");
        throw new MappingAuditStop(guid, [name(identity)]);
      }
      const { webUrl } = run.config.profile;
      const groupSlug = getSourceProviderAdapter(run.source.provider).ghes.pendingTeamOwnerSlug?.(
        team.data.organization,
        source_url,
      );
      // The pending team still belongs to its exported organization until GHES imports it.
      return [
        {
          ...identity,
          target_url: targetUrl(webUrl, "orgs", groupSlug ?? login, "teams", binding.target),
          recommended_action: "import",
        },
        {
          model_name: "organization",
          source_url: team.data.organization,
          target_url: targetUrl(webUrl, run.migration.targetOrg),
          recommended_action: "map",
        },
      ];
    });
  let failures: string[];
  try {
    const prepared = await appliance.ssh.mappingRecords(guid, true);
    failures = unconfirmedMappings(prepared.stdout, applied, run.archived, name, creates);
    if (!failures.length && holdsForVerification(run.migration))
      run.verificationMappingSha256 = Bun.SHA256.hash(
        JSON.stringify({ maps: [...applied], confirmed: prepared.stdout }),
        "hex",
      );
  } catch {
    run.signal?.throwIfAborted();
    throw new MappingAuditStop(guid, ["unavailable GUID audit"]);
  }
  run.signal?.throwIfAborted();
  if (failures.length) {
    run.reviewStop?.(guid, "mapping_audit");
    throw new MappingAuditStop(guid, failures);
  }
}

async function sharedArchiveRows(
  run: StartedImport,
  members: Migration[],
  sourceWebUrl: string,
  archivePath: string,
) {
  const checked = await checkGroupedArchive(
    archivePath,
    {
      sourceProvider: run.source.provider,
      sourceWebUrl,
      targetWebUrl: run.config.profile.webUrl,
      visitIdentity: collectIdentity(run),
      repositories: groupedRepositories(members),
    },
    run.signal,
  );
  if (checked.message)
    throw new ReconciliationRequiredError(
      "The prepared shared archive no longer matches its admitted repositories.",
    );
  run.organizationLogins = checked.organizationLogins;
  return checked.members.flatMap(({ owner, repository }, index) =>
    archiveDestinationRows(
      { organization: owner, repository },
      run.config.profile.webUrl,
      run.migration.targetOrg,
      members[index]!.targetRepo,
    ),
  );
}

async function mapShared(
  run: StartedImport,
  members: Migration[],
  sourceWebUrl: string,
  appliance: Appliance,
  job: GhesImportJob,
) {
  const guid = job.ghesImportId!;
  run.sharedSourceWebUrl = sourceWebUrl.replace(/\/$/, "");
  run.archiveRows = await sharedArchiveRows(run, members, sourceWebUrl, job.archivePath!);
  // The first conflicts read can itself be interrupted on a retained GUID.
  updateGhesImportJobCheckpoint(job.id, "mapping");
  try {
    await applyMappings(run, appliance, job.archivePath!, guid, job);
    return "mapped";
  } catch (error) {
    if (error instanceof TeamCreateCollision) run.reviewStop?.(guid, "mapping_decision");
    if (error instanceof TeamCreateCollision || error instanceof PreparedReview) {
      pauseGroupedMapping(run.migration.id, guid, error.message);
      return "needs_review";
    }
    if (!(error instanceof IdentityDecisionsNeeded)) throw error;
    pauseGroupedMapping(
      run.migration.id,
      guid,
      error.groupedReason(new URL(run.config.profile.webUrl).host),
      error.reviewKeys,
    );
    return "needs_review";
  }
}

async function cleanGroupExport(run: StartedImport, job: GhesImportJob) {
  if (job.sourceWasArchived === false || !job.exporterJobId || !run.worker.cleanup)
    throw new ReconciliationRequiredError("Shared export cleanup requires confirmed ownership");
  await removeExporter(run.worker, job.exporterJobId, job.migrationId);
  if (job.archivePath) await rm(job.archivePath, { force: true });
}

async function openGroupArchive(
  run: StartedImport,
  members: Migration[],
  saved: GhesImportJob | null,
) {
  for (const { id } of excludedExportOwners(run.migration.id)) {
    const excluded = reloadJob(id);
    await cleanGroupExport(run, excluded);
    deleteGhesImportJob(excluded.id);
  }
  if (saved) await cleanGroupExport(run, saved);
  run.signal?.throwIfAborted();
  await exportSource(run, saved, members);
  const job = await awaitArchive(run, true);
  await releaseExporter(run, job);
  return job;
}

async function verifyGroup(
  run: StartedImport,
  members: Migration[],
  appliance: Appliance,
  guid: string,
) {
  const rows = auditedRepositories(
    (await appliance.ssh.repositoryAudit(guid)).stdout,
    run.config.profile.webUrl,
  );
  const expected = run.archiveRows!.filter((row) => row.model_name === "repository");
  if (
    rows.length !== members.length ||
    !expected.every((binding, i) =>
      rows.some(
        (row) =>
          row?.source === binding.source_url &&
          row.owner?.toLowerCase() === members[i]!.targetOrg.toLowerCase() &&
          row.name?.toLowerCase() === members[i]!.targetRepo.toLowerCase(),
      ),
    )
  ) {
    if (rows.length && rows.every(Boolean)) run.reviewStop?.(guid, "repository_audit");
    throw new ImportedOwnerUnconfirmed(
      "GHES did not confirm every repository in the shared import",
    );
  }
  const read = run.source.readImportedRepository ?? readImportedRepository;
  for (const member of members) {
    const found = await read(run.config, member.targetOrg, member.targetRepo, run.signal);
    if (
      found.type !== "Organization" ||
      found.owner.toLowerCase() !== member.targetOrg.toLowerCase() ||
      found.name.toLowerCase() !== member.targetRepo.toLowerCase()
    ) {
      run.reviewStop?.(guid, "repository_readback");
      throw new ImportedOwnerUnconfirmed("GHES did not confirm the shared import destinations");
    }
  }
}

async function executeShared(
  run: StartedImport,
  claims: Claims,
  members: Migration[],
  base: string,
  saved: GhesImportJob | null,
) {
  const continuing = saved?.phase === "mapping_review";
  let job =
    continuing || saved?.phase === "archive_review"
      ? saved
      : await openGroupArchive(run, members, saved);
  let allowUpload: (() => boolean) | undefined;
  if (!continuing) {
    await scanBeforeUpload(run, job);
    const result = await checkGroupedExportBeforeUpload(
      claims,
      run.source.provider,
      base,
      run.config.profile.webUrl,
    );
    allowUpload = result.allowUpload;
    if (result.message) return getMigration(run.migration.id)!;
  }
  run.signal?.throwIfAborted();
  const appliance = await connectAppliance(run, job);
  if (!continuing) {
    if (!(await transferArchive(run, appliance, job, job.archivePath!, allowUpload)))
      return getMigration(run.migration.id)!;
    job = await prepareImport(run, appliance, job);
  }
  const guid = job.ghesImportId!;
  if ((await mapShared(run, members, base, appliance, job)) === "needs_review")
    return getMigration(run.migration.id)!;
  run.signal?.throwIfAborted();
  job = await importArchive(run, appliance, job, guid);
  await auditImport(run, appliance, guid);
  await verifyGroup(run, members, appliance, guid);
  if (await unlockGuid(run, appliance, job, guid, claims, members))
    return getMigration(run.migration.id)!;
  await removeArchives(appliance, job.archivePath!);
  return settled(run.migration, "succeeded");
}

// Dispatch supplies a currently authorized, ordered group. Only explicit mapping review or a
// proven local export may re-enter here; an interrupted import never runs audit or unlock again.
export async function runGroupedGhesImport(
  claims: Claims,
  base: string,
  source: ExporterGhesSourceAdapter,
  emit: MigrationEventEmitter,
  prepareRetry?: PrepareRetryPolicy,
) {
  const members = claimedGroupMembers(claims, source.provider);
  const migration = members[0]!;
  const signal = AbortSignal.any(claims.map((c) => c.signal));
  signal.throwIfAborted();
  const saved = getGhesImportJobByMigrationId(migration.id);
  if (
    saved &&
    (!(hasFreshExportCheckpoint(migration.id) || hasGroupedMappingCheckpoint(migration.id)) ||
      saved.sourceWasArchived === false)
  )
    throw new ReconciliationRequiredError("Shared import has an unresolved checkpoint");
  if (
    members.some((member) => {
      const options = tryParsePersistedRequestOptions(member.requestOptions);
      return !options || options.lockSource || options.archiveSource;
    })
  )
    throw new GhesImportDiagnostic("Shared exports cannot lock source repositories");
  if (members.some((member) => holdsForVerification(member) !== holdsForVerification(migration)))
    throw new GhesImportDiagnostic(
      "Shared import members must use the same verification hold policy",
    );
  const run = startImport({
    prepareRetry,
    migration,
    source,
    emit,
    signal,
    recovering: false,
    worker: null,
    ssh: null,
    sourceUnlockRequired: false,
  });
  try {
    run.leaderSignal = claims[0]!.signal;
    return await executeShared(run, claims, members, base, saved);
  } catch (error) {
    return await settleShared(run, error);
  } finally {
    run.ssh?.disconnect();
  }
}

function stoppedBeforeGroupUpload(job: GhesImportJob, error: unknown, signal?: AbortSignal) {
  if (error instanceof ReconciliationRequiredError || error instanceof ExporterOwnershipError)
    return false;
  if (job.phase === "archive_ready" || job.phase === "archive_review")
    return (
      signal?.aborted ||
      error instanceof ExporterArchiveRefused ||
      (isKnownFailure(error) && error.code === "appliance-capacity")
    );
  if (job.phase === "exporting")
    return (
      signal?.aborted ||
      error instanceof ExportFailedError ||
      error instanceof ExporterArchiveRefused
    );
  return (
    (job.phase === "failed" && error instanceof ExportFailedError) ||
    (job.phase === "cancelled" && error instanceof DOMException && error.name === "AbortError")
  );
}

async function settleLocalGroupExport(run: StartedImport, job: GhesImportJob, error: unknown) {
  const cancelled = run.signal?.aborted === true || job.phase === "cancelled";
  try {
    if (job.phase === "exporting") {
      if (!job.exporterJobId) throw new ExporterOwnershipError();
      await run.worker.cancel(
        job.exporterJobId,
        run.migration.id,
        AbortSignal.timeout(EXPORTER_STOP_TIMEOUT_MS),
      );
    }
    await cleanGroupExport(run, job);
    clearStoppedGroupExport(job.id, run.migration.id, job.phase);
    const reason = cancelled
      ? "Shared export cancelled"
      : isKnownFailure(error)
        ? error.message
        : failureReason(error, job, false);
    return settled(run.migration, cancelled ? "cancelled" : "failed", reason);
  } catch {
    return settled(
      run.migration,
      "reconciliation_required",
      "Shared exporter cleanup requires administrator verification",
    );
  }
}

async function settleShared(run: StartedImport, error: unknown) {
  const { migration, signal } = run;
  const job = getGhesImportJobByMigrationId(migration.id);
  if (job?.phase === "restoring_grants")
    return settled(migration, "reconciliation_required", job.failureReason);
  if (isMigrationRetirement(signal))
    return settled(migration, "reconciliation_required", RETIRED_REASON);
  if (job && stoppedBeforeGroupUpload(job, error, signal))
    return settleLocalGroupExport(run, job, error);
  if (job && (job.phase === "importing" || AFTER_IMPORT_PHASES.includes(job.phase))) {
    const host = new URL(run.config.profile.webUrl).host;
    const reason =
      error instanceof ImportedIdentityUnconfirmed
        ? error.message
        : `This import stopped after it started on ${host}. Check the repository lock state there. An administrator needs to check the import on ${host} before it can go further.`;
    updateGhesImportJobCheckpoint(job.id, job.phase, { failureReason: reason });
    return settled(migration, "reconciliation_required", reason);
  }
  if (job?.phase === "transferring" || job?.phase === "exporting")
    return settled(
      migration,
      "reconciliation_required",
      "Shared import stopped with an unconfirmed checkpoint. An administrator must check it before restarting.",
    );
  return await settleInterruptedImport(run, error);
}

async function importArchive(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
  guid: string,
): Promise<GhesImportJob> {
  updateGhesImportJobCheckpoint(job.id, "importing", {
    requiresIdentityAudit: run.teamBindings.size > 0,
    verificationMappingSha256: run.verificationMappingSha256,
  });
  announce(run, "importing", "Importing archive into GHES", "IMPORTING_GIT");
  await appliance.commands.import(appliance.remoteArchivePath, guid);
  run.importAcknowledged = true;
  updateGhesImportJobCheckpoint(job.id, "auditing");
  run.signal?.throwIfAborted();
  return reloadJob(run.migration.id);
}

async function auditImport(run: StartedImport, appliance: Appliance, guid: string) {
  announce(run, "auditing", "Checking for GHES import errors");
  const failures = await appliance.commands.audit(guid);
  if (failures > 0) {
    run.reviewStop?.(guid, "failed_records");
    throw new GhesImportDiagnostic(`GHES import audit found ${failures} failed record(s)`);
  }
}

async function readImportedRepository(
  config: GhesTargetConnectionConfig,
  owner: string,
  repo: string,
  signal?: AbortSignal,
) {
  const client = createSingleClient({ token: config.siteAdminToken }, config.profile.apiUrl, {
    fetch,
  });
  const { data } = await client.repos.get({ owner, repo, request: { signal, redirect: "manual" } });
  return { owner: data.owner.login, type: data.owner.type, name: data.name };
}

async function confirmImportedOwner(run: StartedImport, ssh: GhesImportClient, guid: string) {
  const { sourceOrg, sourceRepo, targetOrg, targetRepo } = run.migration;
  const read = run.source.readImportedRepository ?? readImportedRepository;
  const audit = await ssh
    .repositoryAudit(guid)
    .then((result) => auditedRepository(result.stdout, run.config.profile.webUrl))
    .catch(() => null);
  const matches =
    audit?.owner?.toLowerCase() === targetOrg.toLowerCase() &&
    audit.name?.toLowerCase() === targetRepo.toLowerCase();
  const found = matches
    ? await read(run.config, targetOrg, targetRepo, run.signal).catch(() => null)
    : null;
  const actualOwner = matches ? found?.owner : audit?.owner;
  if (
    found?.type === "Organization" &&
    found.owner.toLowerCase() === targetOrg.toLowerCase() &&
    found.name.toLowerCase() === targetRepo.toLowerCase()
  )
    return;
  if (found) run.reviewStop?.(guid, "repository_readback");
  else if (audit && !matches) run.reviewStop?.(guid, "repository_audit");
  const host = new URL(run.config.profile.webUrl).hostname;
  if (
    actualOwner &&
    actualOwner.toLowerCase() !== targetOrg.toLowerCase() &&
    /^[a-z0-9-]+$/i.test(actualOwner)
  ) {
    throw new ImportedOwnerUnconfirmed(
      `${sourceOrg}/${sourceRepo} was imported to ${actualOwner} instead of ${targetOrg} and stays locked. Ask an administrator to check the import on ${host} before continuing.`,
    );
  }
  throw new ImportedOwnerUnconfirmed(
    `${sourceOrg}/${sourceRepo} was imported, but ${host} didn't confirm it as ${targetOrg}/${targetRepo}, so it stays locked. Ask an administrator to check the import on ${host} before continuing.`,
  );
}

async function unlockRepository(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
  guid: string,
) {
  if (job.phase !== "unlocking" && job.phase !== "auditing") {
    throw new ReconciliationRequiredError(
      `GHES import job reached unexpected completion phase '${job.phase}'`,
    );
  }
  await confirmImportedOwner(run, appliance.ssh, guid);
  return unlockGuid(run, appliance, job, guid);
}

async function verifyImportedIdentities(run: StartedImport, appliance: Appliance, guid: string) {
  if (!reloadJob(run.migration.id).requiresIdentityAudit) return;
  // A recovering worker has no original team bindings against which to verify the audit.
  if (!run.teamBindings.size)
    throw new ImportedIdentityUnconfirmed(
      guid,
      "the imported identities",
      "the original import checks are unavailable",
    );
  let teamsConfirmed = false;
  try {
    const audit = await appliance.ssh.mappingRecords(guid, true);
    teamsConfirmed = confirmedTeams(
      audit.stdout,
      run.teamBindings,
      run.config.profile.webUrl,
      run.migration.targetOrg,
      !!run.source.conflictBasedCloudTeams,
    );
    if (teamsConfirmed) {
      teamsConfirmed = await confirmCreatedTeams(run);
      if (!teamsConfirmed) run.reviewStop?.(guid, "team_readback");
    } else if (audit.stdout.trim()) run.reviewStop?.(guid, "identity_audit");
  } catch {
    teamsConfirmed = false;
    // Keep the repository locked if either independent check is unavailable.
  }
  if (!teamsConfirmed)
    throw new ImportedIdentityUnconfirmed(
      guid,
      "the imported teams",
      "the audit or team readback did not confirm the exported teams, members and repository access",
    );
}

async function confirmCreatedTeams(run: StartedImport) {
  const { isSuspended } = targetLookups(run);
  const read = run.source.readCreatedTeam ?? readCreatedTeam;
  const org = run.migration.targetOrg;
  for (const [source, binding] of run.teamBindings) {
    if (binding.decision !== "create") continue;
    const actual = await read(run.config, org, binding.target, run.signal);
    if (
      !run.approvedUsers ||
      !(await matchesExportedTeam(
        run.exportedTeams.get(source),
        org,
        binding.target,
        run.approvedUsers,
        run.archiveRows ?? [],
        actual,
        isSuspended,
        (login) =>
          announce(
            run,
            "auditing",
            `Team membership not confirmed for ${login} in ${actual.name} (left the company; GHES does not show suspended members).`,
          ),
        (login) => isActiveOrganizationOwner(run.config, org, login, run.signal),
      ))
    )
      return false;
  }
  return true;
}

async function unlockGuid(
  run: StartedImport,
  appliance: Appliance,
  job: GhesImportJob,
  guid: string,
  claims?: Claims,
  members = [run.migration],
) {
  run.signal?.throwIfAborted();
  await verifyImportedIdentities(run, appliance, guid);
  for (const member of members) {
    const problem = await unconfirmedGitLabRole(
      member,
      run.config,
      run.approvedUsers?.byKey,
      run.signal,
    );
    if (problem) {
      // A saved auditing phase cannot establish completion in this attempt.
      if (run.importAcknowledged && !run.recovering && !run.signal?.aborted)
        run.reviewStop?.(guid, "permission_readback");
      throw new ImportedIdentityUnconfirmed(
        guid,
        `access on ${member.targetOrg}/${member.targetRepo}`,
        problem,
        job.phase === "unlocking",
      );
    }
  }
  run.signal?.throwIfAborted();
  const grants = recordedGrants(
    job,
    guid,
    claims ? claimedGroupMembers(claims, run.source.provider) : [run.migration],
    run.teamBindings,
    run.archiveRows ?? [],
    run.config.profile.webUrl,
  );
  if (holdsForVerification(run.migration)) {
    if (job.ghesImportId !== guid || (run.prepareRetry && !run.prepareRetry.ownsClaim()))
      throw new Error("GHES verification claim changed");
    const events = saveVerificationHold(
      job,
      appliance.attempt,
      run.config,
      appliance.remoteArchivePath,
      members,
      grants,
    );
    run.sourceUnlockRequired = false; // Keep any source lock and its attribution for finalization.
    for (const event of events) broadcastMigrationEvent(event.migrationId, event);
    return true;
  }
  updateGhesImportJobCheckpoint(job.id, "unlocking");
  announce(run, "unlocking", "Unlocking imported GHES repository");
  await appliance.commands.unlock(guid);
  await restoreTeamGrants(job, guid, grants, run.config, claims, run.signal, run.source.grantFetch);
  updateGhesImportJobCheckpoint(job.id, "succeeded");
  return false;
}

/** Archives are only copies; failing to remove one does not change the import outcome. */
async function removeArchives(
  appliance: Pick<Appliance, "ssh" | "remoteArchivePath">,
  archivePath: string,
): Promise<void> {
  await appliance.ssh.removeArchive(appliance.remoteArchivePath).catch(() => {});
  await rm(archivePath, { force: true }).catch(() => {});
}

function collectIdentity(run: StartedImport) {
  return (kind: "user" | "team", url: unknown, record: unknown) => {
    run.archived[kind].add(url);
    if (kind === "team") run.exportedTeams.set(url, run.exportedTeams.has(url) ? null : record);
  };
}

async function checkArchivePreflight(run: StartedImport, job: GhesImportJob, path: string) {
  const { sourceOrg, sourceRepo, requestOptions } = run.migration;
  const repo = `${sourceOrg}/${sourceRepo}`;
  const choice = tryParsePersistedRequestOptions(requestOptions)?.targetRepoVisibility ?? "private";
  const beforeUpload = job.phase !== "preparing";
  if (job.phase === "archive_review" && (await hashArchive(path, run.signal)) !== job.archiveSha256)
    throw new GhesImportDiagnostic(
      "The kept export changed. Restart the migration to export again.",
    );
  const grants = grantArchiveDigest(run.migration);
  const digest = grants ?? (run.migration.ownerUserId ? new Bun.CryptoHasher("sha256") : undefined);
  const inspection = inspectRepositoryArchive(path, run.signal, collectIdentity(run), digest);
  const { allPrivate, ownership, noOrganization, organizationLogins } = await inspection.catch(
    (error) => {
      if (job.phase === "preparing" && job.ghesImportId && error instanceof UnreadableArchive) {
        throw new SavedArchiveReview(
          KnownFailure.uploadedArchiveUnreadable(repo, run.config.profile.webUrl),
        );
      }
      if (!["archive_ready", "archive_review"].includes(job.phase)) throw new SavedArchiveReview();
      run.signal?.throwIfAborted();
      throw KnownFailure.archiveVisibilityUnknown(repo);
    },
  );
  if (!allPrivate && choice !== "public") {
    if (!["archive_ready", "archive_review"].includes(job.phase)) throw new SavedArchiveReview();
    throw KnownFailure.archiveTooOpen(repo, run.config.profile.webUrl, choice);
  }
  const slug = sourceRepo.split("/").at(-1);
  if (
    !ownership ||
    (ownership.name !== slug && new URL(ownership.repository).pathname.split("/").at(-1) !== slug)
  ) {
    const detail = KnownFailure.archiveOwnerMissing(
      repo,
      noOrganization ? getSourceProviderAdapter(run.source.provider).ghes.ownerLabel : undefined,
    );
    if (!["archive_ready", "archive_review"].includes(job.phase))
      throw new SavedArchiveReview(detail);
    throw detail;
  }
  run.organizationLogins = organizationLogins;
  run.archiveRows = archiveDestinationRows(
    ownership,
    run.config.profile.webUrl,
    run.migration.targetOrg,
    run.migration.targetRepo,
  );
  if (!beforeUpload) return;
  const archiveHash = digest?.digest("hex");
  const grantRepository =
    !!grants && ownership.repository === `${ownership.organization}/repos/${sourceRepo}`;
  return decisionCheck(run, job, repo, ownership.repository, grantRepository, archiveHash);
}

function decisionCheck(
  run: StartedImport,
  job: GhesImportJob,
  repo: string,
  repository: string,
  grantRepository: boolean,
  archiveHash?: string,
) {
  const suffix = `/${repo}`;
  const base = repository.endsWith(suffix) ? repository.slice(0, -suffix.length) : "";
  const identities: ArchivedIdentity[] = [];
  for (const kind of ["user", "team"] as const)
    for (const url of run.archived[kind])
      identities.push(archiveIdentity(run.migration, base, kind, url));
  const localDecisions =
    job.phase !== "transferring" &&
    supportsGroupedImports(
      run.migration.sourceProvider,
      run.migration.targetPlatform,
      run.migration.sourceApiUrl,
    );
  return (upload = true) => {
    run.signal?.throwIfAborted();
    const reason = localDecisions && checkDecisions(run.migration, identities, true, archiveHash);
    if (reason) throw new PreImportReview(reason);
    if (upload && archiveHash && grantRepository && job.phase !== "transferring") {
      const save = () =>
        recordMissingTeamGrants(job, archiveHash, [run.migration], [repository], run.exportedTeams);
      getDb().transaction(save).immediate();
    }
    return true;
  };
}

// A prior transfer or prepare may already have written to the appliance.
class SavedArchiveReview extends ReconciliationRequiredError {
  constructor(detail?: KnownFailure) {
    super(
      detail?.message ??
        "Archive visibility could not be approved for saved appliance work. Inspect the archive on GHES before continuing.",
    );
  }
}

/** Runs every phase from the saved checkpoint through unlock; each phase writes its own checkpoint. */
async function importFromCheckpoint(run: StartedImport, opened: GhesImportJob) {
  let job = resolveResumePoint(run, opened);
  if (job.phase === "exporting") job = await awaitArchive(run);
  const archivePath = job.archivePath;
  if (!archivePath) {
    if (job.phase === "transferring" || job.ghesImportId) throw new SavedArchiveReview();
    throw new Error("GHES import archive checkpoint is missing");
  }
  if (job.phase === "archive_ready") await releaseExporter(run, job);
  if (["archive_ready", "archive_review", "transferring"].includes(job.phase))
    await scanBeforeUpload(run, job);
  const checkDecisionsBeforeUpload = [
    "archive_ready",
    "archive_review",
    "transferring",
    "preparing",
  ].includes(job.phase)
    ? await checkArchivePreflight(run, job, archivePath)
    : undefined;
  checkDecisionsBeforeUpload?.(false);
  const appliance = await connectAppliance(run, job);
  if (["archive_ready", "archive_review", "transferring"].includes(job.phase)) {
    await transferArchive(run, appliance, job, archivePath, checkDecisionsBeforeUpload);
    job = await prepareImport(run, appliance, job);
  }
  const guid = job.ghesImportId;
  if (!guid) throw new ReconciliationRequiredError("GHES Migration GUID is missing");
  if (job.phase === "preparing") {
    await applyMappings(run, appliance, archivePath, guid, job);
    job = await importArchive(run, appliance, job, guid);
  }
  if (job.phase === "auditing") await auditImport(run, appliance, guid);
  if (await unlockRepository(run, appliance, job, guid)) return true;
  await removeArchives(appliance, archivePath);
  return false;
}

// ── Settlement ─────────────────────────────────────────────────────────────

interface ImportFailure {
  state: "reconciliation_required" | "cancelled" | "failed";
  reason: string;
  /** Keep the saved phase because a GUID exists or the appliance step's outcome is unknown. */
  keepsPhase: boolean;
}

function namesItsCause(error: unknown): error is Error {
  return (
    error instanceof ChangedArchiveUpload ||
    error instanceof ExporterArchiveRefused ||
    error instanceof GhesImportDiagnostic ||
    error instanceof GhesMigratorBusyError ||
    error instanceof ExporterOwnershipError
  );
}

/** Whether the appliance may have applied a step whose result this process never saw. */
function uncertainApplianceStep(error: unknown, current: GhesImportJob | null): boolean {
  const phase = current?.phase;
  if (error instanceof ChangedArchiveUpload) return true;
  if (!phase) return false;
  if (AFTER_IMPORT_PHASES.includes(phase) || phase === "mapping" || phase === "importing")
    return true;
  return phase === "preparing" && !current.ghesImportId && !(error instanceof RejectedPrepare);
}

/**
 * The operator-safe reason: the checkpoint reached and, when our code knows
 * it, the cause. Any other error's text stays hidden behind a generic word.
 */
function failureReason(error: unknown, current: GhesImportJob | null, aborted: boolean): string {
  if (
    error instanceof ImportedIdentityUnconfirmed ||
    error instanceof ImportedOwnerUnconfirmed ||
    (isKnownFailure(error) && error.code === "export-preflight")
  )
    return error.message;
  if (error instanceof ExporterSourceResolutionError || error instanceof LoopbackSourceError)
    return error.message;
  const phase = current?.phase ?? "initialization";
  const checkpoint = `GHES import${current?.ghesImportId ? ` ${current.ghesImportId}` : ""} reached ${phase}`;
  const detail = AFTER_IMPORT_PHASES.includes(phase)
    ? `${checkpoint}; check audit and unlock for that GUID before continuing.`
    : error instanceof ExportFailedError
      ? error.message
      : namesItsCause(error)
        ? `${checkpoint}. ${error.message}`
        : isKnownFailure(error)
          ? checkpoint
          : `${checkpoint}. ${aborted ? "Operation aborted" : "Operation failed"}`;
  return safeErrorReason(error, detail);
}

/** Turns an interruption into the migration state, its reason and whether the phase stays. */
function classifyImportFailure(
  error: unknown,
  current: GhesImportJob | null,
  aborted: boolean,
): ImportFailure {
  if (isKnownFailure(error) && error.code === "appliance-capacity") {
    // A prior SCP may already have written a partial archive. Keep it and its source lock for review.
    const priorTransfer = current?.phase === "transferring";
    return {
      state: priorTransfer ? "reconciliation_required" : aborted ? "cancelled" : "failed",
      reason: error.message,
      keepsPhase: priorTransfer,
    };
  }
  if (error instanceof KnownPreImportStop) {
    // A proven pre-import stop, not an uncertain write: the mapping checkpoint
    // and GUID stay so an explicit restart re-reads conflicts for the same
    // prepared archive, and the appliance is released for other imports.
    const archiveNeedsReview =
      error instanceof IdentityDecisionsNeeded && error.decisions.some((row) => row.archiveRecord);
    return {
      state:
        error instanceof PreImportReview || archiveNeedsReview
          ? "reconciliation_required"
          : "failed",
      reason: error.message,
      keepsPhase: true,
    };
  }
  const uncertain = uncertainApplianceStep(error, current);
  const ambiguous =
    uncertain ||
    error instanceof ReconciliationRequiredError ||
    error instanceof ExporterOwnershipError;
  return {
    state: ambiguous ? "reconciliation_required" : aborted ? "cancelled" : "failed",
    reason: failureReason(error, current, aborted),
    keepsPhase:
      Boolean(current?.ghesImportId) ||
      uncertain ||
      error instanceof SavedArchiveReview ||
      error instanceof RouteConfigurationChangedError,
  };
}

/** Stops the exporter for an operator cancellation; an ownership failure replaces the error. */
async function stopCancelledExporter(
  run: ImportRun,
  current: GhesImportJob | null,
  error: unknown,
): Promise<unknown> {
  if (!run.signal?.aborted || current?.phase !== "exporting" || !current.exporterJobId)
    return error;
  try {
    await run.worker?.cancel(current.exporterJobId, run.migration.id);
    if (run.worker) await removeExporter(run.worker, current.exporterJobId, run.migration.id);
  } catch (cancelError) {
    if (
      cancelError instanceof ExporterOwnershipError ||
      cancelError instanceof ReconciliationRequiredError
    )
      return cancelError;
  }
  return error;
}

async function settleInterruptedImport(run: ImportRun, error: unknown): Promise<Migration> {
  if (error instanceof SupersededUpload) {
    run.sourceUnlockRequired = false;
    return settled(
      run.migration,
      "reconciliation_required",
      "GHES upload checkpoint changed before retry.",
    );
  }
  if (isMigrationRetirement(run.signal)) {
    // This process is only detaching (server retirement). The exporter, its
    // source lock, and every checkpoint stay exactly as saved so recovery
    // resumes the same exporter; nothing is stopped, unlocked or persisted.
    run.sourceUnlockRequired = false;
    return settled(run.migration, "reconciliation_required", RETIRED_REASON);
  }
  const current = getGhesImportJobByMigrationId(run.migration.id);
  // The prepared archive is the export a restart from mapping imports, so a
  // source lock this run owns stays until that import finishes or fails for
  // another reason. Ownership is the saved observation; nothing else changes.
  if (error instanceof KnownPreImportStop || current?.phase === "pending")
    run.sourceUnlockRequired = false;
  if (current?.phase === "restoring_grants")
    return settled(run.migration, "reconciliation_required", current.failureReason);
  const cause = await stopCancelledExporter(run, current, error);
  const failure = classifyImportFailure(cause, current, run.signal?.aborted === true);
  if (current) {
    updateGhesImportJobCheckpoint(current.id, failure.keepsPhase ? current.phase : failure.state, {
      failureReason: failure.reason,
    });
  }
  return settled(run.migration, failure.state, failure.reason);
}

/**
 * Unlocks a source this run locked, unless the outcome needs reconciliation.
 * `result` is null when settlement itself threw; the unlock is still attempted.
 */
async function releaseSourceLock(
  run: ImportRun,
  result: Migration | null,
): Promise<Migration | null> {
  if (
    !run.sourceUnlockRequired ||
    !run.source.unlockSource ||
    result?.state === "reconciliation_required"
  )
    return result;
  try {
    await run.source.unlockSource(run.migration);
    clearReleasedSourceLock(run.migration.id);
    return result;
  } catch (error) {
    const current = getGhesImportJobByMigrationId(run.migration.id);
    const reason = safeErrorReason(
      error,
      `${run.source.displayName} source unlock requires reconciliation${current?.ghesImportId ? ` for GHES import ${current.ghesImportId} (${current.phase})` : ""}`,
    );
    if (current) {
      updateGhesImportJobCheckpoint(
        current.id,
        current.ghesImportId ? current.phase : "reconciliation_required",
        { failureReason: reason },
      );
    }
    return settled(run.migration, "reconciliation_required", reason);
  }
}

/** The target is finished. Only source cleanup may have been interrupted. */
async function finishSucceededCheckpoint(run: StartedImport): Promise<Migration> {
  if (run.sourceUnlockRequired) {
    run.sourceUnlockRequired = false;
    await run.source.unlockSource?.(run.migration);
    clearReleasedSourceLock(run.migration.id);
  }
  return completeGhesMigration(run.migration, run.source, run.emit);
}

async function execute(
  migration: Migration,
  options: Pick<GhesMigrationOptions, "signal" | "emit" | "prepareRetry">,
  recovering: boolean,
  source: ExporterGhesSourceAdapter,
): Promise<Migration> {
  if (migration.sourceProvider !== source.provider) {
    throw new TypeError(`${source.displayName} GHES source adapter does not match the migration`);
  }
  const held = getMigration(migration.id);
  if (held?.state === "awaiting_verification") return held;
  if (readVerification(migration.id))
    return settled(
      migration,
      "reconciliation_required",
      "The saved GHES verification requires administrator review.",
    );
  const run: ImportRun = {
    migration,
    source,
    prepareRetry: options.prepareRetry,
    emit: options.emit,
    signal: options.signal,
    recovering,
    worker: null,
    ssh: null,
    sourceUnlockRequired: false,
  };
  let result: Migration | null = null;
  try {
    const started = startImport(run);
    const job = await openImportJob(started);
    if (job.phase === "succeeded") return await finishSucceededCheckpoint(started);
    result = (await importFromCheckpoint(started, job))
      ? getMigration(migration.id)
      : settled(migration, "succeeded");
  } catch (error) {
    result = await settleInterruptedImport(run, error);
  } finally {
    run.ssh?.disconnect();
    result = await releaseSourceLock(run, result);
  }
  if (result?.state === "succeeded") return completeGhesMigration(result, source, options.emit);
  return result ?? settled(migration, "failed", "GHES migration did not settle");
}

async function completeGhesMigration(
  migration: Migration,
  source: ExporterGhesSourceAdapter,
  emit: MigrationEventEmitter,
) {
  const result = settled(migration, "succeeded");
  emitImportStep(emit, migration.id, "succeeded", "GHES migration completed", "SUCCEEDED");
  try {
    result.targetCounts = await (source.fetchTargetCounts ?? fetchMigrationTargetCounts)(result);
  } catch (error) {
    const reason = targetCountFailureReason(error);
    console.warn(`Target resource counts unavailable for migration ${migration.id}: ${reason}`);
    emitImportStep(
      emit,
      migration.id,
      "succeeded",
      `Migration succeeded, but target resource counts could not be collected: ${reason}. Use Fetch counts on the migration detail page to retry.`,
      "SUCCEEDED",
    );
  }
  return result;
}

function verificationFailure(id: string) {
  const job = getGhesImportJobByMigrationId(id);
  if (job?.phase === "restoring_grants") return job.failureReason;
  if (job?.phase === "unlocking")
    return "GHES unlock outcome is unconfirmed. Review the saved import on the appliance.";
  return "GHES verification could not start. Check the saved checkpoint and authorization.";
}

async function runApprovedUnlock(
  migration: Migration,
  options: GhesMigrationOptions,
  source: ExporterGhesSourceAdapter,
) {
  const claims = options.claims!;
  const signal = AbortSignal.any(claims.map((claim) => claim.signal));
  const run: ImportRun = {
    migration,
    source,
    emit: options.emit,
    signal,
    recovering: false,
    worker: null,
    ssh: null,
    sourceUnlockRequired: false,
  };
  let result: Migration;
  try {
    const getConfig = () => source.getConfig(migration.targetProfileId, migration.sourceApiUrl);
    const config = getConfig();
    options.verification!(config, false, getConfig);
    source.assertSource(migration);
    const ssh = source.createSshClient(config);
    run.ssh = ssh;
    await ssh.connect(signal);
    const { job, proof } = options.verification!(config, true, getConfig);
    const commands = applianceCommands(ssh, config, job.id, proof.attempt, signal);
    emitImportStep(run.emit, migration.id, "unlocking", "Unlocking verified GHES import");
    signal.throwIfAborted();
    await commands.unlock(proof.guid);
    await restoreTeamGrants(
      job,
      proof.guid,
      proof.grants,
      config,
      claims,
      signal,
      source.grantFetch,
    );
    updateGhesImportJobCheckpoint(job.id, "succeeded");
    await removeArchives({ ssh, remoteArchivePath: proof.archive.remotePath }, proof.archive.path);
    run.sourceUnlockRequired = job.sourceWasArchived === false;
    result = settled(migration, "succeeded");
  } catch {
    result = settled(migration, "reconciliation_required", verificationFailure(migration.id));
  } finally {
    run.ssh?.disconnect();
  }
  result = (await releaseSourceLock(run, result))!;
  return result.state === "succeeded" && claims.length === 1
    ? completeGhesMigration(result, source, options.emit)
    : result;
}

export async function runExporterGhesMigration(
  options: GhesMigrationOptions,
  source: ExporterGhesSourceAdapter,
): Promise<Migration> {
  if (options.sourceProvider !== source.provider) {
    throw new TypeError(
      `${source.displayName} GHES executor requires sourceProvider '${source.provider}'`,
    );
  }
  if (!options.id)
    throw new TypeError(`${source.displayName} GHES executor requires a persisted migration ID`);
  const migration = getMigration(options.id);
  if (migration?.targetPlatform !== "ghes" || migration.sourceProvider !== source.provider) {
    throw new TypeError(`Persisted ${source.displayName} GHES migration was not found`);
  }
  if (options.verification && options.claims?.length)
    return runApprovedUnlock(migration, options, source);
  if (options.claims)
    return runGroupedGhesImport(
      options.claims,
      getSourceProviderAdapter(source.provider).ghes.archiveBase!(migration.sourceApiUrl),
      source,
      options.emit,
      options.prepareRetry,
    );
  return execute(migration, options, false, source);
}

export function resumeExporterGhesMigration(
  migration: Migration,
  emit: MigrationEventEmitter,
  signal: AbortSignal | undefined,
  source: ExporterGhesSourceAdapter,
): Promise<Migration> {
  if (migration.sourceProvider !== source.provider || migration.targetPlatform !== "ghes") {
    throw new TypeError(`Only ${source.displayName}-to-GHES migrations can use this recovery path`);
  }
  return execute(migration, { emit, signal }, true, source);
}

export const defaultGhesWait = sleep;
