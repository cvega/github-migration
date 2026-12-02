import { dashboardSummary } from "$lib/server/application/dashboard/summary";
import { pickerTarget } from "$lib/server/core/target-organizations";
import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = async ({ locals, route }) => {
  const summary = dashboardSummary(locals);
  if (route?.id !== "/migrate/new" && route?.id !== "/profile/[id]") return summary;
  if (!summary.targetProfiles) return summary;
  const targetProfiles = await Promise.all(summary.targetProfiles.map(pickerTarget));
  return { ...summary, targetProfiles };
};
