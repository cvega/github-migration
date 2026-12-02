import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CreateMigrationRequest, Migration } from "$lib/migrate/types";
import { config } from "$lib/server/core/config";
import type { GitHubClients } from "$lib/server/core/github";
import { type GitHubClient, isVersionAtLeast, sourceTlsPolicyError } from "$lib/server/core/github";
import { sleep } from "$lib/server/core/polling";
import { sourceFetch } from "$lib/server/core/source-ca";
import { getGitHubSourcePlatform } from "$lib/source-provider";
import { getOrgDatabaseId } from "./migration-source";
import { ghecUploadsUrl, uploadArchive } from "./upload";

const MIN_GHES_VERSION = "3.15.0";

function exportId(value: unknown): number {
  if (
    typeof value !== "number" &&
    typeof value !== "bigint" &&
    !(typeof value === "string" && /^[1-9]\d*$/.test(value))
  )
    throw new Error("Invalid GHES export ID");
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Invalid GHES export ID");
  return id;
}

export async function checkGhesVersion(client: GitHubClient): Promise<string> {
  const { data } = await client.request("GET /meta");
  const version = "installed_version" in data && data.installed_version;
  if (typeof version !== "string" || !version) throw new Error("Could not determine GHES version");
  if (!isVersionAtLeast(version, MIN_GHES_VERSION)) {
    throw new Error(`GHES version ${version} is below minimum required ${MIN_GHES_VERSION}`);
  }
  return version;
}

export async function startGitArchiveExport(
  client: GitHubClient,
  org: string,
  repo: string,
  signal?: AbortSignal,
): Promise<number> {
  const { data } = await client.request("POST /orgs/{org}/migrations", {
    org,
    repositories: [repo],
    exclude_metadata: true,
    request: { retries: 0, signal },
  });
  return exportId(data.id);
}

export async function startMetadataArchiveExport(
  client: GitHubClient,
  org: string,
  repo: string,
  skipReleases: boolean,
  lockSource: boolean,
  signal?: AbortSignal,
): Promise<number> {
  const { data } = await client.request("POST /orgs/{org}/migrations", {
    org,
    repositories: [repo],
    exclude_git_data: true,
    exclude_releases: skipReleases,
    lock_repositories: lockSource,
    exclude_owner_projects: true,
    request: { retries: 0, signal },
  });
  return exportId(data.id);
}

async function getArchiveStatus(
  client: GitHubClient,
  org: string,
  archiveId: number,
): Promise<string> {
  const { data } = await client.request("GET /orgs/{org}/migrations/{migration_id}", {
    org,
    migration_id: archiveId,
  });
  return data.state;
}

async function getArchiveUrl(
  client: GitHubClient,
  org: string,
  archiveId: number,
): Promise<string> {
  const { data, headers } = await client.request(
    "GET /orgs/{org}/migrations/{migration_id}/archive",
    {
      org,
      migration_id: archiveId,
      request: { redirect: "manual" },
    },
  );
  const location = headers?.location || (typeof data === "string" ? data.trim() : "");
  if (!location) throw new Error(`GHES export ${archiveId} did not return an archive URL`);
  return location;
}

export async function waitForArchive(
  client: GitHubClient,
  org: string,
  archiveId: number,
  signal?: AbortSignal,
  pollInterval = 60_000,
  maxWaitMs = 2 * 60 * 60 * 1_000,
): Promise<string> {
  const deadline = Date.now() + maxWaitMs;
  while (!signal?.aborted) {
    const status = await getArchiveStatus(client, org, archiveId);
    if (status === "exported") return getArchiveUrl(client, org, archiveId);
    if (status === "failed") throw new Error(`Archive export ${archiveId} failed`);
    if (Date.now() >= deadline) {
      throw new Error(
        `Archive export ${archiveId} timed out after ${Math.round(maxWaitMs / 60_000)} minutes`,
      );
    }
    await sleep(pollInterval, signal);
  }
  throw new Error("Archive wait aborted");
}

const defaultTransportDependencies = {
  startGitArchiveExport,
  startMetadataArchiveExport,
  waitForArchive,
  getOrgDatabaseId,
  uploadArchive,
};
let transportDependencies = { ...defaultTransportDependencies };
const ARCHIVE_REDIRECT_LIMIT = 5;
const ARCHIVE_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1_000;
const ARCHIVE_MAX_BYTES = 50 * 1024 * 1024 * 1024;

type ArchiveOptions = Pick<
  CreateMigrationRequest,
  "directPassthrough" | "lockSource" | "noSslVerify" | "skipReleases"
> & { signal?: AbortSignal };

export function __setArchiveTransportDependenciesForTests(
  overrides: Partial<typeof defaultTransportDependencies>,
): () => void {
  transportDependencies = { ...defaultTransportDependencies, ...overrides };
  return () => {
    transportDependencies = { ...defaultTransportDependencies };
  };
}

async function runArchivePair<Left, Right>(
  parentSignal: AbortSignal | undefined,
  left: (signal: AbortSignal) => Promise<Left>,
  right: (signal: AbortSignal) => Promise<Right>,
): Promise<[Left, Right]> {
  const controller = new AbortController();
  const signal = parentSignal
    ? AbortSignal.any([parentSignal, controller.signal])
    : controller.signal;
  const pending = [left(signal), right(signal)] as const;
  try {
    return await Promise.all(pending);
  } catch (error) {
    controller.abort();
    await Promise.allSettled(pending);
    throw error;
  }
}

export class IncompleteArchivePairError extends Error {
  constructor(gitArchiveId: number) {
    super(
      `Git archive export ${gitArchiveId} was accepted; check the source exports before restarting`,
    );
  }
}

async function startArchivePair(
  clients: GitHubClients,
  migration: Migration,
  options: ArchiveOptions,
): Promise<{ gitArchiveId: number; metadataArchiveId: number }> {
  const gitArchiveId = await transportDependencies.startGitArchiveExport(
    clients.source,
    migration.sourceOrg,
    migration.sourceRepo,
    options.signal,
  );
  try {
    options.signal?.throwIfAborted();
    const metadataArchiveId = await transportDependencies.startMetadataArchiveExport(
      clients.source,
      migration.sourceOrg,
      migration.sourceRepo,
      options.skipReleases ?? false,
      options.lockSource ?? false,
      options.signal,
    );
    return { gitArchiveId, metadataArchiveId };
  } catch {
    throw new IncompleteArchivePairError(gitArchiveId);
  }
}

type ArchiveIds = { gitArchiveId: number; metadataArchiveId: number };
type ArchiveUrls = { gitArchiveUrl: string; metadataArchiveUrl: string };
type ArchivePaths = { gitPath: string; metadataPath: string };

export async function resolveMigrationArchives(
  clients: GitHubClients,
  migration: Migration,
  options: ArchiveOptions,
  emitStep: (message: string) => void,
  markExportPending?: (pending: boolean) => void,
): Promise<ArchiveUrls> {
  if (getGitHubSourcePlatform(migration.sourceApiUrl) === "ghec") {
    emitStep("GHEC to GHEC migration - no archive export needed");
    return { gitArchiveUrl: "", metadataArchiveUrl: "" };
  }

  emitStep(
    options.directPassthrough
      ? "Exporting archives from source (direct transfer)"
      : "Exporting archives from source",
  );
  options.signal?.throwIfAborted();
  markExportPending?.(true);
  const archiveIds = await startArchivePair(clients, migration, options);
  markExportPending?.(false);
  if (options.directPassthrough) {
    return passthroughArchiveUrls(clients, migration, archiveIds, options.signal);
  }

  emitStep("Waiting for archive exports to complete");
  const sourceUrls = await waitForArchivePair(clients, migration, archiveIds, options.signal);
  return transferArchivesToTarget(clients, migration, options, sourceUrls, emitStep);
}

/** Direct transfer hands GitHub the source archive URLs, pinned to the source origin. */
async function passthroughArchiveUrls(
  clients: GitHubClients,
  migration: Migration,
  { gitArchiveId, metadataArchiveId }: ArchiveIds,
  signal: AbortSignal | undefined,
): Promise<ArchiveUrls> {
  const gitArchiveUrl = await transportDependencies.waitForArchive(
    clients.source,
    migration.sourceOrg,
    gitArchiveId,
    signal,
  );
  const metadataArchiveUrl = await transportDependencies.waitForArchive(
    clients.source,
    migration.sourceOrg,
    metadataArchiveId,
    signal,
  );
  assertTrustedArchiveHost(gitArchiveUrl, migration.sourceApiUrl);
  assertTrustedArchiveHost(metadataArchiveUrl, migration.sourceApiUrl);
  return { gitArchiveUrl, metadataArchiveUrl };
}

function waitForArchivePair(
  clients: GitHubClients,
  migration: Migration,
  { gitArchiveId, metadataArchiveId }: ArchiveIds,
  parentSignal: AbortSignal | undefined,
): Promise<[string, string]> {
  return runArchivePair(
    parentSignal,
    (signal) =>
      transportDependencies.waitForArchive(
        clients.source,
        migration.sourceOrg,
        gitArchiveId,
        signal,
      ),
    (signal) =>
      transportDependencies.waitForArchive(
        clients.source,
        migration.sourceOrg,
        metadataArchiveId,
        signal,
      ),
  );
}

/** Download both archives into a private directory, upload them, then remove it. */
async function transferArchivesToTarget(
  clients: GitHubClients,
  migration: Migration,
  options: ArchiveOptions,
  sourceUrls: [string, string],
  emitStep: (message: string) => void,
): Promise<ArchiveUrls> {
  emitStep("Downloading archives from source");
  const archiveBase = config.archive.downloadRoot();
  mkdirSync(archiveBase, { recursive: true });
  const temporaryDirectory = mkdtempSync(join(archiveBase, "gh-migrate-"));
  try {
    const paths = {
      gitPath: join(temporaryDirectory, "git-archive.tar.gz"),
      metadataPath: join(temporaryDirectory, "metadata-archive.tar.gz"),
    };
    await downloadArchivePair(clients, migration, options, sourceUrls, paths);
    emitStep("Uploading archives to GitHub storage");
    const archiveUrls = await uploadArchivePair(clients, migration, paths, options.signal);
    emitStep("Archives uploaded");
    return archiveUrls;
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function downloadArchivePair(
  clients: GitHubClients,
  migration: Migration,
  options: ArchiveOptions,
  [gitSourceUrl, metadataSourceUrl]: [string, string],
  { gitPath, metadataPath }: ArchivePaths,
): Promise<void> {
  const sourceToken = await clients.getSourceToken();
  await runArchivePair(
    options.signal,
    (signal) =>
      downloadArchiveToFile(gitSourceUrl, sourceToken, gitPath, {
        noSslVerify: options.noSslVerify,
        sourceApiUrl: migration.sourceApiUrl,
        signal,
      }),
    (signal) =>
      downloadArchiveToFile(metadataSourceUrl, sourceToken, metadataPath, {
        noSslVerify: options.noSslVerify,
        sourceApiUrl: migration.sourceApiUrl,
        signal,
      }),
  );
}

async function uploadArchivePair(
  clients: GitHubClients,
  migration: Migration,
  { gitPath, metadataPath }: ArchivePaths,
  signal: AbortSignal | undefined,
): Promise<ArchiveUrls> {
  const organizationId = await transportDependencies.getOrgDatabaseId(
    clients.targetGraphql,
    migration.targetOrg,
  );
  const targetToken = await clients.getTargetToken();
  const gitArchiveUrl = await transportDependencies.uploadArchive(
    Bun.file(gitPath),
    "git-archive.tar.gz",
    organizationId,
    targetToken,
    ghecUploadsUrl(migration.targetApiUrl),
    signal,
  );
  const metadataArchiveUrl = await transportDependencies.uploadArchive(
    Bun.file(metadataPath),
    "metadata-archive.tar.gz",
    organizationId,
    targetToken,
    ghecUploadsUrl(migration.targetApiUrl),
    signal,
  );
  return { gitArchiveUrl, metadataArchiveUrl };
}

export function assertTrustedArchiveHost(downloadUrl: string, sourceApiUrl: string): void {
  const download = new URL(downloadUrl);
  const source = new URL(sourceApiUrl);
  if (download.origin !== source.origin) {
    throw new Error(
      `Refusing to send credentials to ${download.origin} - expected ${source.origin}`,
    );
  }
}

interface ArchiveDownloadOptions {
  noSslVerify?: boolean;
  sourceApiUrl: string;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
}
type ArchiveWriter = ReturnType<ReturnType<typeof Bun.file>["writer"]>;
const ARCHIVE_REDIRECT_STATUSES = [301, 302, 303, 307, 308];

async function downloadArchiveToFile(
  url: string,
  token: string,
  destinationPath: string,
  options: ArchiveDownloadOptions,
): Promise<void> {
  const maxBytes = options.maxBytes ?? ARCHIVE_MAX_BYTES;
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? ARCHIVE_DOWNLOAD_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  let writer: ArchiveWriter | undefined;
  try {
    const response = await fetchFollowingTrustedRedirects(url, token, options, signal);
    const body = archiveBodyWithinLimit(response, maxBytes);
    writer = Bun.file(destinationPath).writer();
    await writeArchiveWithinLimit(body, writer, maxBytes, signal);
  } catch (error) {
    // Never leave a partial archive that a later step could upload.
    rmSync(destinationPath, { force: true });
    throw error;
  } finally {
    writer?.end();
  }
}

/**
 * Follows a bounded number of redirects manually so every hop is checked
 * against the source origin before the source token is sent to it.
 */
async function fetchFollowingTrustedRedirects(
  url: string,
  token: string,
  options: ArchiveDownloadOptions,
  signal: AbortSignal,
): Promise<Response | undefined> {
  let currentUrl = url;
  let response: Response | undefined;
  for (let redirects = 0; redirects <= ARCHIVE_REDIRECT_LIMIT; redirects += 1) {
    response = await fetchArchiveFromSource(currentUrl, token, options, signal);
    if (!ARCHIVE_REDIRECT_STATUSES.includes(response.status)) break;
    const location = response.headers.get("location");
    if (!location) throw new Error("Archive redirect did not include a location");
    if (redirects === ARCHIVE_REDIRECT_LIMIT) {
      throw new Error("Archive download exceeded the redirect limit");
    }
    currentUrl = new URL(location, currentUrl).toString();
  }
  return response;
}

function fetchArchiveFromSource(
  url: string,
  token: string,
  options: ArchiveDownloadOptions,
  signal: AbortSignal,
): Promise<Response> {
  assertTrustedArchiveHost(url, options.sourceApiUrl);
  const policyError = options.noSslVerify && sourceTlsPolicyError(options.sourceApiUrl);
  if (policyError) throw new Error(policyError);
  const transport = options.noSslVerify ? fetch : sourceFetch(options.sourceApiUrl);
  return transport(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "manual",
    signal,
    ...(options.noSslVerify ? { tls: { rejectUnauthorized: false } } : {}),
  });
}

function archiveBodyWithinLimit(
  response: Response | undefined,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  if (!response?.ok) throw new Error(`Download failed: ${response?.status ?? "no response"}`);
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Archive exceeds the ${maxBytes}-byte download limit`);
  }
  if (!response.body) throw new Error("Archive download returned an empty body");
  return response.body;
}

/** Streams the body to disk, stopping as soon as it passes the size limit. */
async function writeArchiveWithinLimit(
  body: ReadableStream<Uint8Array>,
  writer: ArchiveWriter,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  let bytesWritten = 0;
  const reader = body.getReader();
  while (true) {
    signal.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) break;
    bytesWritten += value.byteLength;
    if (bytesWritten > maxBytes) {
      await reader.cancel();
      throw new Error(`Archive exceeds the ${maxBytes}-byte download limit`);
    }
    writer.write(value);
  }
  await writer.flush();
}
