import type { BatchMigrationRequest, CreateMigrationRequest } from "$lib/migrate/types";
import { getSourceProjectIdentity } from "$lib/source-provider";

export function normalizedBatchRequests(
  request: BatchMigrationRequest,
  existingKeys?: ReadonlySet<string>,
) {
  const sourceProvider = request.sourceProvider ?? "github";
  const { items, repos, groupRepositories: _group, ...options } = request;
  const keys = new Set(existingKeys);
  const selected: (CreateMigrationRequest & { targetRepo: string })[] = [];
  for (const item of items ??
    repos?.map((sourceRepo) => ({ sourceRepo, targetRepo: undefined })) ??
    []) {
    const sourceRepo = item.sourceRepo.trim();
    if (!sourceRepo) continue;
    const targetRepo = item.targetRepo || getSourceProjectIdentity(sourceProvider, sourceRepo).name;
    const key = `${sourceRepo}\0${targetRepo}`.toLowerCase();
    if (keys.has(key)) continue;
    keys.add(key);
    selected.push({ ...options, sourceProvider, sourceRepo, targetRepo });
  }
  return selected;
}
