import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import SftpClient from "ssh2-sftp-client";
import { config } from "$lib/server/core/config";
import { type ConfigIssue, collectConfigIssues } from "$lib/server/core/config-issue";
import { verifySshHostKey } from "$lib/server/core/ssh-host-key";

interface SftpArchiveConfig {
  host: string;
  port: number;
  username: string;
  privateKey: string;
  hostFingerprint: string;
  sharedHome: string;
  archiveDirectory: string;
  maxArchiveBytes: number;
}

export interface SftpArchiveClient {
  connect(config: Record<string, unknown>): Promise<unknown>;
  stat(path: string): Promise<{ size?: number | string }>;
  fastGet(remotePath: string, localPath: string): Promise<string>;
  end(): Promise<unknown>;
}

interface ArchiveDependencies {
  config: SftpArchiveConfig;
  createClient(): SftpArchiveClient;
  newId(): string;
}

const settings = config.sources.bitbucket;

function loadSftpArchiveConfig(): SftpArchiveConfig {
  const url = settings.sftpUrl();
  const username = settings.sshUsername();
  const privateKey = settings.sshPrivateKey();
  const hostFingerprint = settings.sshHostFingerprint();
  const archive = config.archive.directory();
  return {
    host: settings.sshHost() || url.hostname,
    port: settings.sshPort(),
    username,
    privateKey,
    hostFingerprint,
    sharedHome: settings.sharedHome(),
    archiveDirectory: archive,
    maxArchiveBytes: settings.maxArchiveBytes(),
  };
}

/** Settings and fixed rules that keep Bitbucket SFTP from working; never values. */
export function getBitbucketSftpIssues(): ConfigIssue[] {
  return collectConfigIssues([
    settings.sftpUrl,
    settings.sshUsername,
    settings.sshPrivateKey,
    settings.sshHostFingerprint,
    config.archive.directory,
    settings.sharedHome,
    settings.sshPort,
    settings.maxArchiveBytes,
  ]);
}

function defaultDependencies(): ArchiveDependencies {
  return {
    config: loadSftpArchiveConfig(),
    createClient: () => new SftpClient() as SftpArchiveClient,
    newId: () => Bun.randomUUIDv7(),
  };
}

function safeSize(value: number | string | undefined): number {
  const size = typeof value === "string" ? Number(value) : value;
  if (size === undefined || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("Bitbucket archive size was invalid");
  }
  return size;
}

interface ArchivePaths {
  finalPath: string;
  partialPath: string;
  remotePath: string;
}

/** Local paths use a fresh ID inside ARCHIVE_DIR; only the remote name derives from the export ID. */
async function archivePaths(exportId: string, deps: ArchiveDependencies): Promise<ArchivePaths> {
  const root = resolve(deps.config.archiveDirectory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const baseName = `bitbucket-${deps.newId()}.tar`;
  const finalPath = resolve(root, baseName);
  const partialPath = `${finalPath}.partial`;
  if (resolve(finalPath, "..") !== root || resolve(partialPath, "..") !== root) {
    throw new Error("Bitbucket archive path escaped ARCHIVE_DIR");
  }
  const remotePath = join(
    deps.config.sharedHome,
    "data/migration/export",
    `Bitbucket_export_${exportId}.tar`,
  ).replaceAll("\\", "/");
  return { finalPath, partialPath, remotePath };
}

/** Downloads to the partial path and returns the size the server reported before transfer. */
async function fetchArchive(
  sftp: SftpArchiveClient,
  paths: ArchivePaths,
  deps: ArchiveDependencies,
  signal: AbortSignal | undefined,
): Promise<number> {
  await sftp.connect({
    host: deps.config.host,
    port: deps.config.port,
    username: deps.config.username,
    privateKey: deps.config.privateKey,
    hostVerifier: (key: Buffer) => verifySshHostKey(key, deps.config.hostFingerprint),
  });
  signal?.throwIfAborted();
  const remoteSize = safeSize((await sftp.stat(paths.remotePath)).size);
  if (remoteSize > deps.config.maxArchiveBytes) {
    throw new RangeError(`Bitbucket archive exceeds the ${deps.config.maxArchiveBytes}-byte limit`);
  }
  await sftp.fastGet(paths.remotePath, paths.partialPath);
  return remoteSize;
}

/** A truncated transfer or a planted link must never be promoted to the final archive. */
async function assertCompleteArchive(partialPath: string, remoteSize: number): Promise<void> {
  const downloaded = await lstat(partialPath);
  if (!downloaded.isFile() || downloaded.isSymbolicLink()) {
    throw new Error("Downloaded Bitbucket archive was not a regular file");
  }
  if (downloaded.size !== remoteSize) {
    throw new Error("Downloaded Bitbucket archive size did not match the source");
  }
}

export async function downloadBitbucketArchive(
  exportId: string,
  signal?: AbortSignal,
  dependencies?: ArchiveDependencies,
): Promise<string> {
  if (!/^[1-9]\d*$/.test(exportId)) {
    throw new TypeError("Bitbucket export ID must be a positive integer");
  }
  signal?.throwIfAborted();
  const deps = dependencies ?? defaultDependencies();
  const paths = await archivePaths(exportId, deps);
  const sftp = deps.createClient();
  // Ending the session interrupts an in-flight transfer when the caller aborts.
  const abort = () => {
    void sftp.end().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });

  try {
    const remoteSize = await fetchArchive(sftp, paths, deps, signal);
    signal?.throwIfAborted();
    await assertCompleteArchive(paths.partialPath, remoteSize);
    await rename(paths.partialPath, paths.finalPath);
    return paths.finalPath;
  } catch (error) {
    await rm(paths.partialPath, { force: true }).catch(() => {});
    await rm(paths.finalPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    await sftp.end().catch(() => {});
  }
}
