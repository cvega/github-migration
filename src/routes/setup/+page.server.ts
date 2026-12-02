import { currentSetupReadiness } from "$lib/server/application/dashboard/onboarding";
import { setupRoutes } from "$lib/server/application/dashboard/setup-routes";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, parent }) => {
  requireAdminIfAuthEnabled(locals);

  const { targetProfiles = [] } = await parent();
  return {
    setup: currentSetupReadiness(),
    targets: targetProfiles.map((profile) => ({
      ...profile,
      ...setupRoutes(profile, profile.capabilities),
    })),
  };
};
