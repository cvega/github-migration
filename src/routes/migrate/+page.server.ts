import { migrationHistory } from "$lib/server/application/migrations/history";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ url, locals }) => {
  return migrationHistory(url.searchParams, locals);
};
