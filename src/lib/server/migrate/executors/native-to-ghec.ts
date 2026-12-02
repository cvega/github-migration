import { rm } from "node:fs/promises";
import type { AuthMode, CreateMigrationRequest, Migration } from "$lib/migrate/types";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { resolveTargetAuth } from "$lib/server/core/auth";
import {
  createTargetClients,
  doesOrgExist,
  doesRepoExist,
  type GitHubTargetClients,
} from "$lib/server/core/github";
import type { SourceProvider } from "$lib/source/types";
import { updateCheckpoint } from "../database/migrations";
import { type abortRepositoryMigration, getOrgDatabaseId } from "../github/migration-source";
import type { MigrationEventEmitter } from "../github/monitor";
import { ghecUploadsUrl, uploadArchive } from "../github/upload";
import { newMigrationRecord } from "../migration-record";
import { emitNativeStep } from "../runs/events";
import { isMigrationRetirement } from "../runs/retirement";
import { requestForMigration, safeParsePersistedRequestOptions } from "../validate";
import { executeArchiveToGhec, type monitorGhecMigration } from "./archive-to-ghec";

const PLACEHOLDER_SOURCE_TOKEN = "not-used";

export interface NativeToGhecDependencies {
  resolveTargetAuth: typeof resolveTargetAuth;
  createClients: typeof createTargetClients;
  doesOrgExist: typeof doesOrgExist;
  doesRepoExist: typeof doesRepoExist;
  getOrgDatabaseId: typeof getOrgDatabaseId;
  uploadArchive: typeof uploadArchive;
  executeArchiveToGhec: typeof executeArchiveToGhec;
  updateCheckpoint: typeof updateCheckpoint;
}

export const nativeToGhecDependencies: NativeToGhecDependencies = {
  resolveTargetAuth,
  createClients: createTargetClients,
  doesOrgExist,
  doesRepoExist,
  getOrgDatabaseId,
  uploadArchive,
  executeArchiveToGhec,
  updateCheckpoint,
};

type NativeRequest = CreateMigrationRequest & { signal?: AbortSignal; emit: MigrationEventEmitter };
type MarkRemoteStart = (unknown: boolean) => void;

/** Waits for, downloads and imports an acknowledged source export. */
export type ContinueFromSourceExport<SourceClient> = (
  request: NativeRequest,
  sourceClient: SourceClient,
  clients: GitHubTargetClients,
  markRemoteStartMayHaveSucceeded: MarkRemoteStart,
  exportId: string,
) => Promise<Migration>;

export function createRunningMigration(input: {
  request: CreateMigrationRequest & { id?: string };
  sourceProvider: SourceProvider;
  sourceApiUrl: string;
  targetProfile: MigrationTargetProfile;
}): Migration {
  return newMigrationRecord({
    id: input.request.id ?? Bun.randomUUIDv7(),
    batchId: null,
    state: "running",
    sourceProvider: input.sourceProvider,
    sourceApiUrl: input.sourceApiUrl,
    sourceRepo: input.request.sourceRepo,
    targetProfile: input.targetProfile,
    targetOrg: input.request.targetOrg,
    targetRepo: input.request.targetRepo,
  });
}

function nativeTargetAuthMode(
  request: CreateMigrationRequest,
  dependencies: Pick<NativeToGhecDependencies, "resolveTargetAuth">,
): AuthMode {
  if (request.targetToken) return "request-pat";
  if (request.targetApp) return "request-app";
  return dependencies.resolveTargetAuth().appId ? "env-app" : "env-pat";
}

function createNativeTargetClients(
  request: CreateMigrationRequest,
  targetApiUrl: string,
  dependencies: Pick<NativeToGhecDependencies, "resolveTargetAuth" | "createClients">,
): GitHubTargetClients {
  const targetAuth = dependencies.resolveTargetAuth(request.targetToken, request.targetApp);
  return dependencies.createClients(targetAuth, targetApiUrl);
}

/** Cancels a GHEC import through the target GraphQL client. */
function abortThroughTargetGraphql(abortMigration: typeof abortRepositoryMigration) {
  return async (clients: GitHubTargetClients, migrationId: string) =>
    abortMigration(clients.targetGraphql, migrationId);
}

function holdForReconciliation(migration: Migration, failureReason: string): Migration {
  return {
    ...migration,
    state: "reconciliation_required",
    failureReason,
    completedAt: new Date().toISOString(),
  };
}

export async function prepareNativeTarget(
  request: CreateMigrationRequest & { signal?: AbortSignal; emit: MigrationEventEmitter },
  migration: Migration,
  dependencies: Pick<
    NativeToGhecDependencies,
    "resolveTargetAuth" | "createClients" | "doesOrgExist" | "doesRepoExist" | "updateCheckpoint"
  >,
): Promise<GitHubTargetClients> {
  const clients = createNativeTargetClients(request, migration.targetApiUrl, dependencies);
  dependencies.updateCheckpoint(migration.id, "preflight", {
    authMode: nativeTargetAuthMode(request, dependencies),
  });
  if (!(await dependencies.doesOrgExist(clients.target, migration.targetOrg))) {
    throw new Error(`Target organization "${migration.targetOrg}" does not exist on GHEC`);
  }
  if (await dependencies.doesRepoExist(clients.target, migration.targetOrg, migration.targetRepo)) {
    emitNativeStep(
      request.emit,
      migration.id,
      `Target repo ${migration.targetOrg}/${migration.targetRepo} already exists`,
    );
  }
  request.signal?.throwIfAborted();
  dependencies.updateCheckpoint(migration.id, "source_export");
  return clients;
}

/**
 * The native-to-GHEC start pipeline shared by sources that export an archive:
 * prepare the target, request the source export, then continue from it.
 */
export async function runNativeToGhecMigration<SourceClient>(input: {
  request: NativeRequest;
  migration: Migration;
  sourceClient: SourceClient;
  dependencies: Parameters<typeof prepareNativeTarget>[2] & {
    abortMigration: typeof abortRepositoryMigration;
    isDefinitiveApiError: (error: unknown) => boolean;
  };
  /** Requests the source export and saves its checkpoint; resolves to the export ID. */
  startSourceExport: (sourceClient: SourceClient) => Promise<string>;
  exportStartedMessage: (exportId: string) => string;
  continueFromExport: ContinueFromSourceExport<SourceClient>;
}): Promise<Migration> {
  const { request, migration, dependencies } = input;
  let clients: GitHubTargetClients | null = null;
  let sourceWriteMayHaveSucceeded = false;
  let remoteStartMayHaveSucceeded = false;
  try {
    clients = await prepareNativeTarget(request, migration, dependencies);
    // The source export is uncertain from the request until its checkpoint is
    // saved: a lost response or a failed checkpoint write may still leave an
    // export running at the source.
    sourceWriteMayHaveSucceeded = true;
    const exportId = await input.startSourceExport(input.sourceClient);
    sourceWriteMayHaveSucceeded = false;
    emitNativeStep(request.emit, migration.id, input.exportStartedMessage(exportId));
    return await input.continueFromExport(
      request,
      input.sourceClient,
      clients,
      (unknown) => {
        remoteStartMayHaveSucceeded = unknown;
      },
      exportId,
    );
  } catch (error) {
    // A definitive provider rejection proves the export was not created.
    if (dependencies.isDefinitiveApiError(error)) sourceWriteMayHaveSucceeded = false;
    return classifyNativeFailure({
      signal: request.signal,
      migration,
      clients,
      sourceWriteMayHaveSucceeded,
      remoteStartMayHaveSucceeded,
      abortMigration: abortThroughTargetGraphql(dependencies.abortMigration),
    });
  }
}

type ResumeCheckpoint = { kind: "monitor" | "export"; id: string };

/**
 * The saved evidence a resume may act on, or the reconciliation result when
 * neither a GHEC import ID nor a confirmed pre-import export with its approved
 * options was saved.
 */
function readResumeCheckpoint(
  migration: Migration,
  getSourceExportId: () => string | null,
):
  | { checkpoint: ResumeCheckpoint; saved: ReturnType<typeof safeParsePersistedRequestOptions> }
  | { refusal: Migration } {
  const saved = migration.requestOptions
    ? safeParsePersistedRequestOptions(migration.requestOptions)
    : null;
  if (migration.githubMigrationId) {
    return { checkpoint: { kind: "monitor", id: migration.githubMigrationId }, saved };
  }
  const exportId = getSourceExportId();
  if (!exportId) {
    return {
      refusal: holdForReconciliation(
        migration,
        "No confirmed pre-import export checkpoint; check the target before restarting",
      ),
    };
  }
  if (!saved) {
    return {
      refusal: holdForReconciliation(
        migration,
        "Approved import options are missing; review the plan and target before restarting",
      ),
    };
  }
  return { checkpoint: { kind: "export", id: exportId }, saved };
}

interface ResumeInput<SourceClient extends { apiUrl: string }> {
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
  migration: Migration;
  dependencies: Pick<NativeToGhecDependencies, "resolveTargetAuth" | "createClients"> & {
    abortMigration: typeof abortRepositoryMigration;
    monitorGhecMigration: typeof monitorGhecMigration;
  };
  getSourceExportId: () => string | null;
  getSourceClient: () => SourceClient;
  resumeMessage: (exportId: string) => string;
  executeFromExport: ContinueFromSourceExport<SourceClient>;
}

async function reconnectToGhecImport<SourceClient extends { apiUrl: string }>(
  input: ResumeInput<SourceClient>,
  clients: GitHubTargetClients,
  githubMigrationId: string,
): Promise<Migration> {
  emitNativeStep(
    input.emit,
    input.migration.id,
    `Reconnecting to in-flight migration ${githubMigrationId}`,
  );
  return input.dependencies.monitorGhecMigration(
    clients,
    input.migration,
    githubMigrationId,
    input.emit,
    input.signal,
  );
}

async function continueConfirmedExport<SourceClient extends { apiUrl: string }>(
  input: ResumeInput<SourceClient>,
  request: NativeRequest,
  clients: GitHubTargetClients,
  exportId: string,
  markRemoteStartMayHaveSucceeded: MarkRemoteStart,
): Promise<Migration> {
  const sourceClient = input.getSourceClient();
  // The saved export ID belongs to the source that accepted it.
  if (sourceClient.apiUrl !== input.migration.sourceApiUrl) {
    return holdForReconciliation(
      input.migration,
      "Configured source URL changed since submission; check the recorded export",
    );
  }
  emitNativeStep(input.emit, input.migration.id, input.resumeMessage(exportId));
  return input.executeFromExport(
    request,
    sourceClient,
    clients,
    markRemoteStartMayHaveSucceeded,
    exportId,
  );
}

export async function resumeNativeToGhecMigration<SourceClient extends { apiUrl: string }>(
  input: ResumeInput<SourceClient>,
): Promise<Migration> {
  const resumable = readResumeCheckpoint(input.migration, input.getSourceExportId);
  if ("refusal" in resumable) return resumable.refusal;
  const { checkpoint, saved } = resumable;
  const request = {
    ...requestForMigration(input.migration, saved ?? {}),
    emit: input.emit,
    signal: input.signal,
  };
  let clients: GitHubTargetClients | null = null;
  let remoteStartMayHaveSucceeded = false;
  try {
    clients = createNativeTargetClients(request, input.migration.targetApiUrl, input.dependencies);
    if (checkpoint.kind === "monitor") {
      return await reconnectToGhecImport(input, clients, checkpoint.id);
    }
    return await continueConfirmedExport(input, request, clients, checkpoint.id, (unknown) => {
      remoteStartMayHaveSucceeded = unknown;
    });
  } catch {
    return classifyNativeFailure({
      signal: input.signal,
      migration: input.migration,
      clients,
      sourceWriteMayHaveSucceeded: false,
      remoteStartMayHaveSucceeded,
      abortMigration: abortThroughTargetGraphql(input.dependencies.abortMigration),
    });
  }
}

export async function uploadAndExecuteNativeArchive(input: {
  request: CreateMigrationRequest;
  migration: Migration;
  clients: GitHubTargetClients;
  archivePath: string;
  archiveName: string;
  uploadMessage: string;
  sourceRepoUrl: string;
  metadataArchiveUrl?: string;
  createMigrationSource: Parameters<typeof executeArchiveToGhec>[0]["createMigrationSource"];
  signal?: AbortSignal;
  emit: MigrationEventEmitter;
  dependencies: NativeToGhecDependencies;
  markRemoteStartMayHaveSucceeded?: (unknown: boolean) => void;
}): Promise<Migration> {
  try {
    emitNativeStep(input.emit, input.migration.id, input.uploadMessage);
    const organizationId = await input.dependencies.getOrgDatabaseId(
      input.clients.targetGraphql,
      input.migration.targetOrg,
    );
    const targetToken = await input.clients.getTargetToken();
    input.signal?.throwIfAborted();
    input.dependencies.updateCheckpoint(input.migration.id, "archive_upload");
    input.markRemoteStartMayHaveSucceeded?.(true);
    const gitArchiveUrl = await input.dependencies.uploadArchive(
      Bun.file(input.archivePath),
      input.archiveName,
      organizationId,
      targetToken,
      ghecUploadsUrl(input.migration.targetApiUrl),
      input.signal,
    );
    return await input.dependencies.executeArchiveToGhec({
      clients: input.clients,
      migration: input.migration,
      request: input.request,
      sourceRepoUrl: input.sourceRepoUrl,
      sourceToken: PLACEHOLDER_SOURCE_TOKEN,
      targetToken,
      gitArchiveUrl,
      metadataArchiveUrl: input.metadataArchiveUrl ?? gitArchiveUrl,
      signal: input.signal,
      emit: input.emit,
      createMigrationSource: input.createMigrationSource,
      markRemoteStartMayHaveSucceeded: input.markRemoteStartMayHaveSucceeded,
    });
  } finally {
    await rm(input.archivePath, { force: true }).catch(() => {});
  }
}

export async function classifyNativeFailure(input: {
  signal?: AbortSignal;
  migration: Migration;
  clients: GitHubTargetClients | null;
  sourceWriteMayHaveSucceeded: boolean;
  remoteStartMayHaveSucceeded: boolean;
  abortMigration: (clients: GitHubTargetClients, migrationId: string) => Promise<boolean>;
}): Promise<Migration> {
  const cancelled = (input.signal?.aborted ?? false) && !isMigrationRetirement(input.signal);
  if (cancelled && input.migration.githubMigrationId && input.clients) {
    try {
      input.migration.state = (await input.abortMigration(
        input.clients,
        input.migration.githubMigrationId,
      ))
        ? "cancelled"
        : "reconciliation_required";
    } catch {
      input.migration.state = "reconciliation_required";
    }
    if (input.migration.state === "reconciliation_required")
      input.migration.failureReason =
        "GHEC cancellation could not be confirmed; check the target before restarting";
  } else if (
    input.sourceWriteMayHaveSucceeded ||
    input.remoteStartMayHaveSucceeded ||
    input.migration.githubMigrationId
  ) {
    input.migration.state = "reconciliation_required";
    input.migration.failureReason = input.sourceWriteMayHaveSucceeded
      ? "Source export outcome is unknown; check the source before restarting"
      : "GHEC import outcome is unknown; check the target before restarting";
  } else {
    input.migration.state = cancelled ? "cancelled" : "failed";
  }
  if (!input.migration.failureReason && input.migration.state !== "cancelled") {
    input.migration.failureReason =
      "Native migration failed before target import; check source export and target configuration";
  }
  input.migration.completedAt = new Date().toISOString();
  input.migration.elapsedSeconds =
    (Date.now() - new Date(input.migration.startedAt).getTime()) / 1_000;
  return input.migration;
}
