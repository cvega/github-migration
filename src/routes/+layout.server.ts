import { dashboardSummary } from "$lib/server/application/dashboard/summary";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = ({ locals }) => {
  return dashboardSummary(locals);
};
