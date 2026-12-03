import { dashboardSummary } from "$lib/server/application/dashboard/summary";
import { listedTarget } from "$lib/server/core/target-list";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals, route }) => {
  const summary = dashboardSummary(locals);
  if (route?.id !== "/migrate/new") return summary;
  if (!summary.targetProfiles) return summary;
  const targetProfiles = summary.targetProfiles.map(listedTarget);
  return { ...summary, targetProfiles };
};
