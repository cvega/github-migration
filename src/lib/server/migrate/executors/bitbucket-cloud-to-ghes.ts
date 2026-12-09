import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Migration } from "$lib/migrate/types";
import { config } from "$lib/server/core/config";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { ExporterOwnershipError, type ExporterWorker, exporterFailures } from "../exporters/worker";
import { bitbucketArchiveRecords } from "../ghes/archive-records";
import {
  defaultGhesWait,
  type ExporterGhesSourceAdapter,
  GhesImportDiagnostic,
  type GhesMigrationOptions,
  resumeExporterGhesMigration,
  runExporterGhesMigration,
} from "../ghes/import";
import { GhesSshClient } from "../ghes/ssh";
import { buildCloudArchive } from "../ports/source-runtime";
import { requestForMigration, validatePersistedServerCredentialScope } from "../validate";

const archivePrefix = (migrationId: string) =>
  `cloud-${createHash("sha256").update(migrationId).digest("hex")}-`;

function cloudWorker(): ExporterWorker {
  const directory = config.archive.directory();
  const attempt = Bun.randomUUIDv7();
  const identify = (request: { migrationId: string }) =>
    archivePrefix(request.migrationId) + attempt;
  return {
    identify,
    async submit(request, signal) {
      const jobId = identify(request);
      const built = await buildCloudArchive(request.sourceOrg, request.sourceRepo, signal);
      try {
        await rename(built, join(directory, `${jobId}.tar.gz`));
      } catch (error) {
        await rm(built, { force: true });
        throw error;
      }
      return { jobId };
    },
    async inspect(jobId, migrationId, signal) {
      const prefix = archivePrefix(migrationId);
      if (
        !jobId.startsWith(prefix) ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(jobId.slice(prefix.length))
      )
        throw new ExporterOwnershipError();
      const path = join(directory, `${jobId}.tar.gz`);
      if (!(await lstat(path).catch(() => null))?.isFile())
        return { jobId, state: "failed", failureReason: exporterFailures.archive };
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
      return { jobId, state: "succeeded", archive: { path, sha256: digest.digest("hex") } };
    },
    // The builder runs in-process with the run's AbortSignal.
    async cancel() {},
  };
}

const adapter: ExporterGhesSourceAdapter = {
  provider: "bitbucket-server",
  displayName: "Bitbucket Cloud",
  getConfig: getGhesTargetConnectionConfig,
  assertSource(migration) {
    if (
      migration.sourceApiUrl !== BITBUCKET_CLOUD_API_URL ||
      config.sources.bitbucket.edition() !== "cloud" ||
      validatePersistedServerCredentialScope(requestForMigration(migration))
    )
      throw new GhesImportDiagnostic("Configured Bitbucket Cloud route changed after submission");
  },
  createWorker: cloudWorker,
  createSshClient: (settings) => new GhesSshClient(settings),
  conflictBasedCloudIdentities: true,
  localMappingRecords: bitbucketArchiveRecords,
  wait: defaultGhesWait,
};
export const cloudToGhes = {
  run: (options: GhesMigrationOptions) => runExporterGhesMigration(options, adapter),
  resume: (migration: Migration, emit: GhesMigrationOptions["emit"], signal?: AbortSignal) =>
    resumeExporterGhesMigration(migration, emit, signal, adapter),
};
