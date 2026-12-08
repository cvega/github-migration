import { lstat } from "node:fs/promises";
import { KnownFailure } from "$lib/server/core/known-failure";
import type { GhesSshClient } from "./ssh";

// A shared import uploads one compressed archive, so measure the whole file once.
export async function checkArchiveUploadSpace(
  path: string,
  repository: string,
  targetWebUrl: string,
  ssh: Pick<GhesSshClient, "availableUploadBytes">,
) {
  const required = Math.ceil((await lstat(path)).size * 2.5);
  const available = await ssh.availableUploadBytes().catch(() => null);
  if (available === null || available < required)
    throw KnownFailure.applianceSpace(repository, targetWebUrl, required, available);
}
