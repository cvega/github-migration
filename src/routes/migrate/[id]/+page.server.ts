import {
  continueImport,
  migrationDetail,
  refreshCounts,
} from "$lib/server/application/migrations/detail";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  return migrationDetail(params.id, locals);
};

export const actions: Actions = {
  continueImport: ({ params, locals }) => continueImport(params.id, locals),
  refreshCounts: async ({ params, locals }) => {
    return refreshCounts(params.id, locals);
  },
};
