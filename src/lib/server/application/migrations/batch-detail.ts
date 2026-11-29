import { error } from "@sveltejs/kit";
import { parsePaginationParams } from "$lib/migrate/types";
import { visibleBatch } from "$lib/server/application/self-service/visible-jobs";
import {
  batchHasSavedTlsOverride,
  getBatchSourceProviderValues,
  getRestartableBatchCount,
} from "$lib/server/migrate/database/batches";
import { getBatchPaginated } from "$lib/server/migrate/manager";
import { isSourceProvider } from "$lib/source-provider";

export function batchDetail(id: string, queryParams: URLSearchParams, locals: App.Locals) {
  const paging = parsePaginationParams(queryParams);
  if (locals?.user?.role === "operator") {
    const result = visibleBatch(locals.user.id, id, paging);
    if (!result) error(404, "Batch not found");
    return {
      scoped: true,
      batch: result.summary,
      migrations: result.migrations,
      restartableCount: 0,
      sourceProvider: null,
    };
  }
  const result = getBatchPaginated(id, paging);
  if (!result) throw error(404, "Batch not found");
  const providers = getBatchSourceProviderValues(id);
  return {
    scoped: false,
    savedInsecureSourceTls: batchHasSavedTlsOverride(id),
    batch: result.summary,
    migrations: result.migrations,
    restartableCount: providers.every(isSourceProvider) ? getRestartableBatchCount(id) : 0,
    sourceProvider: providers.length === 1 && isSourceProvider(providers[0]) ? providers[0] : null,
  };
}
