import { error } from "@sveltejs/kit";
import type { ApplianceWait, BatchImport } from "$lib/migrate/batch-imports";
import { type BatchListItem, parsePaginationParams } from "$lib/migrate/types";
import { getVisibleJob, visibleBatch } from "$lib/server/application/self-service/visible-jobs";
import { getDb } from "$lib/server/core/db";
import { targetVisibility } from "$lib/server/core/target-visibility";
import {
  batchHasSavedTlsOverride,
  batchRestartTarget,
  getBatchSourceProviderValues,
  getRestartableBatchCount,
} from "$lib/server/migrate/database/batches";
import { getMigration, hasBatchAdmissionHold } from "$lib/server/migrate/database/migrations";
import { batchRunnerReview } from "$lib/server/migrate/database/runner-acknowledgement";
import { getBatchPaginated } from "$lib/server/migrate/manager";
import { ghesQueueBlocker } from "$lib/server/migrate/runs/queue";
import { sourceEditionLabel } from "$lib/source/editions";
import { getSourceProviderAdapter, isSourceProvider } from "$lib/source-provider";

import { groupedImportCards } from "./grouped-import-cards";
import { mappingReviewCards } from "./grouped-review";

function applianceWait(
  batch: BatchListItem,
  cards: BatchImport[],
  operatorId?: string,
): ApplianceWait | null {
  if (!batch.queuedCount || batch.mixedRoute || batch.targetPlatform !== "ghes") return null;
  const blocker = ghesQueueBlocker();
  if (!blocker || hasBatchAdmissionHold(batch)) return null;

  // A visible sibling in a partially granted batch does not make the blocker visible.
  const { id, reason } = blocker;
  const job = operatorId === undefined ? getMigration(id) : getVisibleJob(operatorId, id);
  if (!job?.batchId) return { reason };
  if (job.batchId !== batch.id) return { reason, batchId: job.batchId };

  // Scoped cards are renumbered after hidden imports are removed.
  const card = cards.find((entry) => entry.repositories.some((row) => row.migrationId === id));
  return card ? { reason, importNumber: card.number } : { reason };
}

export function batchDetail(id: string, queryParams: URLSearchParams, locals: App.Locals) {
  const paging = parsePaginationParams(queryParams);
  if (locals?.user?.role === "operator") {
    const result = visibleBatch(locals.user.id, id, paging);
    if (!result) error(404, "Batch not found");
    const imports = groupedImportCards(id, [], locals.user.id);
    return {
      ...(imports.length ? { imports } : {}),
      applianceWait: applianceWait(result.summary, imports, locals.user.id),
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
  return getDb().transaction(() => administratorBatchDetail(id, paging, locals))();
}

function administratorBatchDetail(
  id: string,
  paging: ReturnType<typeof parsePaginationParams>,
  locals: App.Locals,
) {
  const result = getBatchPaginated(id, paging);
  if (!result) throw error(404, "Batch not found");
  const target = batchRestartTarget(id);
  const providers = getBatchSourceProviderValues(id);
  const mappingReviews = mappingReviewCards(id, locals);
  // The rendered member list and confirmation tokens share this SQLite snapshot.
  const administrator = !!locals?.authEnabled && locals.user?.role === "admin";
  const imports = groupedImportCards(id, mappingReviews, undefined, administrator);
  const ungrouped = result.summary.groupRepositories === false;
  const runnerReviews = ungrouped
    ? Object.fromEntries(
        result.migrations.data
          .filter((row) => row.state === "reconciliation_required")
          .flatMap((row) => {
            const review = batchRunnerReview(id, row.id, administrator);
            return review ? [[row.id, review] as const] : [];
          }),
      )
    : undefined;
  return {
    applianceWait: applianceWait(result.summary, [...imports, ...mappingReviews]),
    scoped: false,
    runnerReviews,
    batchAdmissionHold: ungrouped
      ? !result.summary.mixedRoute &&
        result.summary.queuedCount > 0 &&
        hasBatchAdmissionHold(result.summary)
      : undefined,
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
