import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { Visibility } from "$lib/repository-visibility";
import { config } from "$lib/server/core/config";
import {
  type GhesTargetExecutionConfig,
  getGhesTargetExecutionConfig,
} from "$lib/server/core/ghes-target";
import { matchSourceEdition } from "$lib/source/editions";
import {
  getSourceProjectIdentity,
  getSourceProviderAdapter,
  groupedArchiveIdentity,
} from "$lib/source-provider";
import {
  type DryRunExport,
  forgetDryRunExport,
  pendingDryRunExports,
  recordDryRunExport,
} from "../database/dry-run-exports";
import { GitLabExporterWorker } from "../exporters/gitlab";
import type { ExporterWorker } from "../exporters/worker";
import type { ArchivedIdentity } from "../ghes/archive-identities";
import { inspectRepositoryArchive } from "../ghes/archive-records";
import { checkGroupedArchive } from "../ghes/grouped-archive";
import { reportedKey } from "../source-identity";

interface DryRunArchiveSelection {
  sourceApiUrl: string;
  targetId: string;
  targetWebUrl: string;
  repositories: readonly { path: string; visibility: Visibility }[];
  revalidate(): void;
}

async function readEvidence(
  path: string,
  sha256: string,
  selection: DryRunArchiveSelection,
  signal: AbortSignal,
) {
  const { sourceApiUrl, repositories, targetWebUrl } = selection;
  const sourceWebUrl = getSourceProviderAdapter("gitlab").ghes.archiveBase!(sourceApiUrl);
  const digest = new Bun.CryptoHasher("sha256");
  const identities = new Map<string, ArchivedIdentity>();
  function visitIdentity(kind: ArchivedIdentity["kind"], raw: unknown) {
    const sourceKind = kind === "team" ? "ghe-migrator:gitlab:team" : "ghe-migrator:gitlab";
    const key =
      typeof raw === "string" && raw.isWellFormed()
        ? reportedKey(sourceKind, sourceApiUrl, raw, sourceWebUrl)
        : null;
    if (!key) throw new Error("Unrecognized identity in dry-run export");
    identities.set(`${kind}\0${key}`, { kind, key });
  }

  const [member] = repositories;
  if (repositories.length === 1 && member) {
    const { namespace, name } = getSourceProjectIdentity("gitlab", member.path);
    const expected = groupedArchiveIdentity.gitlab(sourceWebUrl, namespace, name);
    const { ownership, allPrivate } = await inspectRepositoryArchive(
      path,
      signal,
      visitIdentity,
      digest,
    );
    if (
      ownership?.repository !== expected.repository ||
      ownership.organization !== expected.owner ||
      (!allPrivate && member.visibility !== "public")
    )
      throw new Error("Standalone dry-run export does not match its requested repository");
  } else {
    const checked = await checkGroupedArchive(
      path,
      {
        sourceProvider: "gitlab",
        sourceWebUrl,
        targetWebUrl,
        repositories,
        digest,
        visitIdentity,
      },
      signal,
    );
    if (checked.message)
      throw new Error("Shared dry-run export does not match its requested repositories");
  }
  if (digest.digest("hex") !== sha256) throw new Error("Dry-run export digest changed");
  return [...identities.values()];
}

async function awaitEvidence(
  worker: ExporterWorker,
  jobId: string,
  exportId: string,
  path: string,
  selection: DryRunArchiveSelection,
  signal: AbortSignal,
) {
  for (;;) {
    selection.revalidate();
    const result = await worker.inspect(jobId, exportId, signal);
    if (result.state === "succeeded") {
      if (result.archive.path !== path) throw new Error("Unexpected dry-run archive path");
      return readEvidence(path, result.archive.sha256, selection, signal);
    }
    if (result.state === "failed" || result.state === "cancelled")
      throw new Error("Dry-run export failed");
    await Bun.sleep(1_000);
    signal.throwIfAborted();
  }
}

export class DryRunExportCleanupError extends Error {
  constructor() {
    super("Temporary dry-run export cleanup could not be confirmed");
  }
}

const active = new Map<AbortController, Promise<ArchivedIdentity[]>>();
let accepting = true;

function executionFor(sourceApiUrl: string, targetId: string) {
  const hosting = matchSourceEdition("gitlab", sourceApiUrl)?.hosting;
  if (!hosting) throw new Error("Invalid dry-run export source");
  return getGhesTargetExecutionConfig(targetId, hosting);
}

function location(execution: GhesTargetExecutionConfig) {
  return {
    runtime: execution.exporterRuntime,
    volume: execution.exporterArchiveVolume,
    directory: resolve(execution.archiveDirectory),
  };
}

async function cleanDryRunExport(row: DryRunExport, execution: GhesTargetExecutionConfig) {
  const { runtime, volume, directory } = location(execution);
  if (
    runtime !== row.runtime ||
    volume !== row.volume ||
    directory !== row.directory ||
    row.container_name !== `gh-migrate-gl-${row.export_id}`
  )
    throw new DryRunExportCleanupError();
  try {
    await new GitLabExporterWorker(execution).cleanup(row.container_name, row.export_id);
    await rm(resolve(directory, `${row.container_name}.tar.gz`), { force: true });
    forgetDryRunExport(row.export_id);
  } catch {
    throw new DryRunExportCleanupError();
  }
}

export async function recoverDryRunExports() {
  for (const row of pendingDryRunExports()) {
    try {
      await cleanDryRunExport(row, executionFor(row.source_api, row.target_id));
    } catch {
      // Keep exact ownership for another startup after the runtime is available.
      console.warn("[dry run] Export cleanup remains pending");
    }
  }
  accepting = true;
}

export async function retireDryRunExports() {
  accepting = false;
  for (const controller of active.keys()) controller.abort();
  await Promise.allSettled(active.values());
}

/** Return canonical mapping keys only after the transient export is removed. */
export async function collectGitLabDryRunIdentities(
  selection: DryRunArchiveSelection,
  requestSignal?: AbortSignal,
) {
  if (!accepting) throw new Error("Dry-run export admission is closed");
  const controller = new AbortController();
  const signals = requestSignal ? [controller.signal, requestSignal] : [controller.signal];
  const task = collectEvidence(selection, AbortSignal.any(signals));
  active.set(controller, task);
  try {
    return await task;
  } finally {
    active.delete(controller);
  }
}

async function collectEvidence(selection: DryRunArchiveSelection, requestSignal: AbortSignal) {
  const { sourceApiUrl, targetId, repositories, revalidate } = selection;
  if (!repositories.length) throw new Error("Invalid dry-run export selection");
  const execution = executionFor(sourceApiUrl, targetId);
  const worker = new GitLabExporterWorker(execution);
  const exportId = Bun.randomUUIDv7();
  const { namespace, name } = getSourceProjectIdentity("gitlab", repositories[0]!.path);
  const request = {
    migrationId: exportId,
    sourceProvider: "gitlab" as const,
    sourceApiUrl,
    sourceOrg: namespace,
    sourceRepo: name,
    additionalRepositories:
      repositories.length > 1 ? repositories.slice(1).map(({ path }) => path) : undefined,
    lockSource: false,
  };
  const deadline = AbortSignal.timeout(config.timeouts.ghesExportMs());
  const signal = AbortSignal.any([deadline, requestSignal]);
  const jobId = worker.identify(request);
  const path = resolve(execution.archiveDirectory, `${jobId}.tar.gz`);
  revalidate();
  signal.throwIfAborted();
  const checkpoint = {
    export_id: exportId,
    container_name: jobId,
    source_api: sourceApiUrl,
    target_id: targetId,
    ...location(execution),
  };
  recordDryRunExport(checkpoint);
  let identities: ArchivedIdentity[];
  try {
    const result = await worker.submit(request, signal);
    if (result.jobId !== jobId) throw new Error("Unexpected dry-run exporter ID");
    identities = await awaitEvidence(worker, jobId, exportId, path, selection, signal);
  } finally {
    await cleanDryRunExport(checkpoint, execution);
  }
  signal.throwIfAborted();
  revalidate();
  return identities;
}
