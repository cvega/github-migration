import { lstat, mkdir, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { config } from "$lib/server/core/config";
import type { Hosting } from "$lib/server/core/config/hosting";
import { type ConfigIssue, collectConfigIssues } from "$lib/server/core/config-issue";
import { matchSourceEdition } from "$lib/source/editions";
import type { GitLabClient } from "./client";

type GitLabArchiveClient = Pick<GitLabClient, "downloadProjectExport"> & { apiUrl?: string };

interface GitLabArchiveConfig {
  archiveDirectory: string;
  maxArchiveBytes: number;
  downloadTimeoutMs: number;
}

interface GitLabArchiveDependencies {
  config: GitLabArchiveConfig;
  newId(): string;
}

const archiveDirectory = config.archive.directory;
const maxArchiveBytes = config.sources.gitlab.maxArchiveBytes;
const downloadTimeoutMs = config.timeouts.gitlabArchiveDownloadMs;

function defaultDependencies(hosting?: Hosting): GitLabArchiveDependencies {
  return {
    config: {
      archiveDirectory: archiveDirectory(),
      maxArchiveBytes: maxArchiveBytes(hosting),
      downloadTimeoutMs: downloadTimeoutMs(),
    },
    newId: () => Bun.randomUUIDv7(),
  };
}

/** Settings and fixed rules that keep GitLab archive storage from working; never values. */
export function getGitLabArchiveStorageIssues(hosting?: Hosting): ConfigIssue[] {
  return collectConfigIssues([archiveDirectory, () => maxArchiveBytes(hosting), downloadTimeoutMs]);
}

export async function downloadGitLabArchive(
  client: GitLabArchiveClient,
  projectPath: string,
  signal?: AbortSignal,
  dependencies?: GitLabArchiveDependencies,
): Promise<string> {
  signal?.throwIfAborted();
  const deps =
    dependencies ??
    defaultDependencies(
      client.apiUrl ? matchSourceEdition("gitlab", client.apiUrl)?.hosting : undefined,
    );
  const root = resolve(deps.config.archiveDirectory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const finalPath = resolve(root, `gitlab-${deps.newId()}.tar.gz`);
  const partialPath = `${finalPath}.partial`;
  if (resolve(finalPath, "..") !== root || resolve(partialPath, "..") !== root) {
    throw new Error("GitLab archive path escaped ARCHIVE_DIR");
  }

  try {
    await client.downloadProjectExport(projectPath, partialPath, {
      signal,
      maxBytes: deps.config.maxArchiveBytes,
      timeoutMs: deps.config.downloadTimeoutMs,
    });
    signal?.throwIfAborted();
    const downloaded = await lstat(partialPath);
    if (!downloaded.isFile() || downloaded.isSymbolicLink()) {
      throw new Error("Downloaded GitLab archive was not a regular file");
    }
    if (downloaded.size < 1) throw new Error("Downloaded GitLab archive was empty");
    if (downloaded.size > deps.config.maxArchiveBytes) {
      throw new RangeError(`GitLab archive exceeds the ${deps.config.maxArchiveBytes}-byte limit`);
    }
    await rename(partialPath, finalPath);
    return finalPath;
  } catch (error) {
    await rm(partialPath, { force: true }).catch(() => {});
    await rm(finalPath, { force: true }).catch(() => {});
    throw error;
  }
}
