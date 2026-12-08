import type { BatchMigrationRequest } from "$lib/migrate/types";
import { KnownFailure } from "$lib/server/core/known-failure";
import {
  getMigrationExecutor,
  getSourceProjectIdentity,
  type SourceProvider,
} from "$lib/source-provider";
import type { TargetPlatform } from "$lib/target-platform";
import { profiledExportBytes } from "../ports/source-runtime";

const MAX_REPOSITORIES = 50;
const MAX_BYTES = 20_000_000_000;

type BatchItem = NonNullable<BatchMigrationRequest["items"]>[number];

interface AdmittedBatch {
  sourceProvider: SourceProvider;
  sourceApiUrl: string;
  targetPlatform: TargetPlatform;
  targetOrg: string;
  items: readonly BatchItem[];
}

interface PlannedImport {
  sizeBytes: number;
  repositories: (BatchItem & { sizeBytes: number })[];
}

// Callers supply the exact admitted selection, including each destination name.
export function planGhesImports(batch: AdmittedBatch, readSize = profiledExportBytes) {
  const { sourceProvider, sourceApiUrl, targetPlatform } = batch;
  const executor = getMigrationExecutor(sourceProvider, targetPlatform, sourceApiUrl);
  if (executor !== "gitlab-ghes" && executor !== "bitbucket-server-ghes") return null;

  const projects = new Map<string, PlannedImport["repositories"]>();
  for (const { sourceRepo, targetRepo } of batch.items) {
    const { namespace } = getSourceProjectIdentity(sourceProvider, sourceRepo);
    const sizeBytes = readSize(sourceProvider, sourceApiUrl, sourceRepo);
    if (sizeBytes === null) throw KnownFailure.exportSizeUnknown(sourceRepo);
    const members = projects.get(namespace) ?? [];
    members.push({ sourceRepo, targetRepo, sizeBytes });
    projects.set(namespace, members);
  }

  const imports: PlannedImport[] = [];
  for (const project of Array.from(projects.keys()).sort()) {
    for (const repository of projects.get(project)!) {
      let group = imports.at(-1);
      if (
        !group ||
        group.repositories.length === MAX_REPOSITORIES ||
        group.sizeBytes + repository.sizeBytes > MAX_BYTES
      ) {
        group = { sizeBytes: 0, repositories: [] };
        imports.push(group);
      }
      group.repositories.push(repository);
      group.sizeBytes += repository.sizeBytes;
    }
  }
  return { targetOrg: batch.targetOrg, imports };
}
