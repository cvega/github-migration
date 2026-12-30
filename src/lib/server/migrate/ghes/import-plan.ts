import type { BatchMigrationRequest } from "$lib/migrate/types";
import { KnownFailure } from "$lib/server/core/known-failure";
import {
  getSourceProjectIdentity,
  type SourceProvider,
  supportsGroupedImports,
} from "$lib/source-provider";
import type { TargetPlatform } from "$lib/target-platform";
import { profiledExportBytes } from "../ports/source-runtime";

export const MAX_REPOSITORIES = 50;
export const MAX_BYTES = 20_000_000_000;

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

function fitsImport(count: number, bytes: number) {
  return count <= MAX_REPOSITORIES && bytes <= MAX_BYTES;
}

function reviewedImportPlan(
  batch: AdmittedBatch,
  groups: readonly (readonly string[])[],
  readSize: typeof profiledExportBytes,
) {
  const remaining = new Map(batch.items.map((item) => [item.sourceRepo, item]));
  const imports = groups.map((paths) => {
    const repositories = paths.map((sourceRepo) => {
      const item = remaining.get(sourceRepo);
      if (!item) throw new Error("Reviewed import selection changed");
      remaining.delete(sourceRepo);
      const sizeBytes = readSize(batch.sourceProvider, batch.sourceApiUrl, sourceRepo);
      if (sizeBytes === null) throw KnownFailure.exportSizeUnknown(sourceRepo);
      return { ...item, sizeBytes };
    });
    const sizeBytes = repositories.reduce((total, member) => total + member.sizeBytes, 0);
    if (!repositories.length || !fitsImport(repositories.length, sizeBytes))
      throw new Error("Reviewed import size changed");
    return { sizeBytes, repositories };
  });
  if (remaining.size) throw new Error("Reviewed import selection changed");
  return { targetOrg: batch.targetOrg, imports };
}

// Callers supply the exact admitted selection, including each destination name.
export function planGhesImports(
  batch: AdmittedBatch,
  readSize = profiledExportBytes,
  reviewedGroups?: readonly (readonly string[])[],
) {
  const { sourceProvider, sourceApiUrl, targetPlatform } = batch;
  if (!supportsGroupedImports(sourceProvider, targetPlatform, sourceApiUrl)) return null;
  if (reviewedGroups) return reviewedImportPlan(batch, reviewedGroups, readSize);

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
    const members = projects.get(project)!;
    const projectBytes = members.reduce((total, member) => total + member.sizeBytes, 0);
    let group = imports.at(-1);
    if (
      group &&
      fitsImport(members.length, projectBytes) &&
      !fitsImport(group.repositories.length + members.length, group.sizeBytes + projectBytes)
    ) {
      group = undefined;
    }
    for (const repository of members) {
      if (
        !group ||
        !fitsImport(group.repositories.length + 1, group.sizeBytes + repository.sizeBytes)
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
