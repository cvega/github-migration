import { createHash } from "node:crypto";
import { chown, lstat, mkdir, readdir, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "csv-stringify/sync";
import { KnownFailure } from "$lib/server/core/known-failure";
import { getSourceProjectIdentity } from "$lib/source-provider";
import { MAX_BYTES, MAX_REPOSITORIES } from "../ghes/import-plan";
import { profiledExportBytes } from "../ports/source-runtime";
import type { ExporterArchiveRequest } from "./worker";

export function exportReservation(request: ExporterArchiveRequest, readSize = profiledExportBytes) {
  const first = `${request.sourceOrg}/${request.sourceRepo}`;
  if (!request.additionalRepositories)
    return { size: readSize(request.sourceProvider, request.sourceApiUrl, first) };
  if (
    !request.additionalRepositories.length ||
    request.additionalRepositories.length >= MAX_REPOSITORIES
  )
    throw new TypeError("Invalid shared export repository count");
  const paths = [first, ...request.additionalRepositories];
  if (new Set(paths.map((path) => path.toLowerCase())).size !== paths.length)
    throw new TypeError("Duplicate shared export repository");
  let size = 0;
  const rows = paths.map((path) => {
    const { namespace, name } = getSourceProjectIdentity(request.sourceProvider, path);
    const bytes = readSize(request.sourceProvider, request.sourceApiUrl, path);
    if (bytes === null) throw KnownFailure.exportSizeUnknown(path);
    size += bytes;
    return [namespace, name];
  });
  if (size > MAX_BYTES) throw new TypeError("Shared export exceeds the import size limit");
  return { size, manifest: stringify(rows) };
}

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
  manifest?: string,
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
      if (manifest) {
        const file = join(path, "repositories.csv");
        await writeFile(file, manifest, { flag: "wx", mode: 0o600 });
        await chown(file, owner.uid, owner.gid);
      }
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
