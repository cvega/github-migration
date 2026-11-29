import { currentSetupReadiness } from "$lib/server/application/dashboard/onboarding";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  requireAdminIfAuthEnabled(locals);

  return { setup: currentSetupReadiness() };
};
