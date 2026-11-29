import { migrationStatistics } from "$lib/server/application/migrations/statistics";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return migrationStatistics(url.searchParams);
};
