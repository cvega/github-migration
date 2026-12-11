import { error } from "@sveltejs/kit";
import { parsePaginationParams } from "$lib/migrate/types";
import { visibleBatch } from "$lib/server/application/self-service/visible-jobs";
import { targetVisibility } from "$lib/server/core/target-visibility";
import {
  batchHasSavedTlsOverride,
  batchRestartTarget,
  getBatchSourceProviderValues,
  getRestartableBatchCount,
} from "$lib/server/migrate/database/batches";
import { getBatchPaginated } from "$lib/server/migrate/manager";
import { sourceEditionLabel } from "$lib/source/editions";
import { getSourceProviderAdapter, isSourceProvider } from "$lib/source-provider";

import { groupedImportCards } from "./grouped-import-cards";
import { mappingReviewCards } from "./grouped-review";

export function batchDetail(id: string, queryParams: URLSearchParams, locals: App.Locals) {
  const paging = parsePaginationParams(queryParams);
  if (locals?.user?.role === "operator") {
    const result = visibleBatch(locals.user.id, id, paging);
    if (!result) error(404, "Batch not found");
    const imports = groupedImportCards(id, [], locals.user.id);
    return {
      ...(imports.length ? { imports } : {}),
      scoped: true,
      scopedSourcePlatform: getSourceProviderAdapter(result.summary.sourceProvider).sourcePlatform(
        result.summary.sourceApiUrl,
      ),
      batch: { ...result.summary, sourceApiUrl: "" },
      migrations: {
        ...result.migrations,
        data: result.migrations.data.map((row) => ({
          ...row,
          sourceLabel: sourceEditionLabel(row.sourceProvider, row.sourceApiUrl).label,
          sourceApiUrl: "",
          targetApiUrl: "",
          targetProfileId: "",
        })),
      },
      restartableCount: 0,
      sourceProvider: null,
    };
  }
  const result = getBatchPaginated(id, paging);
  if (!result) throw error(404, "Batch not found");
  const target = batchRestartTarget(id);
  const providers = getBatchSourceProviderValues(id);
  const mappingReviews = mappingReviewCards(id, locals);
  const imports = groupedImportCards(id, mappingReviews);
  return {
    scoped: false,
    mappingReviews,
    ...(imports.length ? { imports } : {}),
    visibility: target ? targetVisibility(target) : null,
    savedInsecureSourceTls: batchHasSavedTlsOverride(id),
    batch: result.summary,
    migrations: result.migrations,
    restartableCount: providers.every(isSourceProvider) ? getRestartableBatchCount(id) : 0,
    sourceProvider: providers.length === 1 && isSourceProvider(providers[0]) ? providers[0] : null,
  };
}
