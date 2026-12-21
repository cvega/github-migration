import { batchDetail } from "$lib/server/application/migrations/batch-detail";
import {
  continueMappingReview,
  continueOwnedMappingReview,
} from "$lib/server/application/migrations/grouped-review";
import { acknowledgeRunnerRelease } from "$lib/server/application/migrations/runner-acknowledgement";
import { loadMigrationVerification } from "$lib/server/application/migrations/verification";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals }) => {
  const detail = batchDetail(params.id, url.searchParams, locals);
  if (!locals?.authEnabled || detail.batch.targetPlatform !== "ghes") return detail;
  const imports = detail.imports ?? [];
  const grouped = new Set(
    imports.flatMap((entry) => entry.repositories.map((row) => row.migrationId)),
  );
  const ids = [
    ...imports.flatMap((entry) => entry.repositories[0]?.migrationId ?? []),
    ...detail.migrations.data.filter((row) => !grouped.has(row.id)).map((row) => row.id),
  ];
  const verificationReviews = Object.fromEntries(
    ids.flatMap((id) => {
      const review = loadMigrationVerification(id, locals);
      return review ? [[id, review] as const] : [];
    }),
  );
  return { ...detail, verificationReviews };
};

export const actions: Actions = {
  acknowledgeRunnerRelease: ({ params, request, locals }) =>
    acknowledgeRunnerRelease(params.id, request, locals),
  continueOwnedImport: ({ params, request, locals }) =>
    continueOwnedMappingReview(params.id, request, locals),
  continueImport: ({ params, request, locals }) =>
    continueMappingReview(params.id, request, locals),
};
