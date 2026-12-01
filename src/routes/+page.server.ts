import { redirect } from "@sveltejs/kit";
import { homeSummary } from "$lib/server/application/dashboard/home";
import { currentSetupReadiness } from "$lib/server/application/dashboard/onboarding";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.user?.role === "operator") return homeSummary(locals);
  const setup = currentSetupReadiness();

  if (setup.needsOnboarding) redirect(307, "/setup");

  return { setup, ...homeSummary(locals) };
};
