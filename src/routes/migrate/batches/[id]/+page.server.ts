import { batchDetail } from "$lib/server/application/migrations/batch-detail";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals }) => {
  return batchDetail(params.id, url.searchParams, locals);
};
