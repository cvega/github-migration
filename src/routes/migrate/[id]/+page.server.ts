import {
  continueImport,
  migrationDetail,
  refreshCounts,
} from "$lib/server/application/migrations/detail";
import { loadMigrationVerification } from "$lib/server/application/migrations/verification";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ params, locals }) => {
  const detail = migrationDetail(params.id, locals);
  const verification =
    detail.migration.targetPlatform === "ghes"
      ? loadMigrationVerification(params.id, locals)
      : null;
  return { ...detail, ...(verification && { verification }) };
};

export const actions: Actions = {
  continueImport: ({ params, locals }) => continueImport(params.id, locals),
  refreshCounts: async ({ params, locals }) => {
    return refreshCounts(params.id, locals);
  },
};
