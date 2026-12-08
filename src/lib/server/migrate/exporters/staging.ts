import { createHash } from "node:crypto";
import { chown, lstat, mkdir, readdir, rm, statfs } from "node:fs/promises";
import { join } from "node:path";
import { KnownFailure } from "$lib/server/core/known-failure";

function prefix(migrationId: string) {
  return `.export-${createHash("sha256").update(migrationId).digest("hex")}-`;
}

async function freeBytes(directory: string) {
  const fs = await statfs(directory);
  return fs.bavail * fs.bsize;
}

async function remainingReservation(directory: string, name: string) {
  const match = /^\.export-[a-f0-9]{64}-(\d+)-([a-z0-9_.-]+)$/.exec(name);
  if (!match) return 0;
  // Both staged clones and the output tar already consume measured free space.
  const child = Bun.spawn(["du", "-sk", join(directory, name)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = await new Response(child.stdout).text();
  const staged = Number(output.split(/\s/)[0]) * 1024;
  const archive = await lstat(join(directory, `${match[2]}.tar.gz`)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const written = (await child.exited) === 0 && Number.isFinite(staged) ? staged : 0;
  return Math.max(0, Number(match[1]) - written - (archive?.blocks ?? 0) * 512);
}

let admission = Promise.resolve();
export function reserveStaging(
  directory: string,
  jobId: string,
  request: { migrationId: string; sourceOrg: string; sourceRepo: string },
  owner: { uid: number; gid: number },
  size: number | null,
  availableBytes: (directory: string) => number | Promise<number> = freeBytes,
): Promise<string> {
  const next = admission.then(async () => {
    const repo = `${request.sourceOrg}/${request.sourceRepo}`;
    if (size === null) throw KnownFailure.exportSizeUnknown(repo);
    const required = Math.ceil((size * 22) / 10);
    const name = `${prefix(request.migrationId) + required}-${jobId}`;
    const path = join(directory, name);
    await mkdir(path, { mode: 0o700 });
    try {
      // Publish the budget before inspecting other jobs, including surviving containers.
      const entries = (await readdir(directory)).filter((entry) => entry !== name);
      const reserved = await Promise.all(
        entries.map((entry) => remainingReservation(directory, entry)),
      );
      const available = Math.max(
        0,
        (await availableBytes(directory)) - reserved.reduce((a, b) => a + b, 0),
      );
      if (required > available) throw KnownFailure.exportSpace(repo, required, available);
      await chown(path, owner.uid, owner.gid);
      return name;
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  });
  admission = next.then(
    () => {},
    () => {},
  );
  return next;
}

export async function releaseStaging(directory: string, migrationId: string) {
  for (const name of await readdir(directory)) {
    if (name.startsWith(prefix(migrationId)))
      await rm(join(directory, name), { recursive: true, force: true });
  }
}
