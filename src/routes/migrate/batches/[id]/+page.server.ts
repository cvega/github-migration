import { batchDetail } from "$lib/server/application/migrations/batch-detail";
import { continueMappingReview } from "$lib/server/application/migrations/grouped-review";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals }) => {
  return batchDetail(params.id, url.searchParams, locals);
};

export const actions: Actions = {
  continueImport: ({ params, request, locals }) =>
    continueMappingReview(params.id, request, locals),
};
