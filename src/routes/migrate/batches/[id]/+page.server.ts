import { batchDetail } from "$lib/server/application/migrations/batch-detail";
import {
  continueMappingReview,
  continueOwnedMappingReview,
} from "$lib/server/application/migrations/grouped-review";
import { acknowledgeRunnerRelease } from "$lib/server/application/migrations/runner-acknowledgement";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals }) => {
  return batchDetail(params.id, url.searchParams, locals);
};

export const actions: Actions = {
  acknowledgeRunnerRelease: ({ params, request, locals }) =>
    acknowledgeRunnerRelease(params.id, request, locals),
  continueOwnedImport: ({ params, request, locals }) =>
    continueOwnedMappingReview(params.id, request, locals),
  continueImport: ({ params, request, locals }) =>
    continueMappingReview(params.id, request, locals),
};
