import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";
import { loadWizardProjects } from "./page-projects.server";

export const load: PageServerLoad = (event) => {
  // Open this entry when the assigned wizard can carry the selection through launch.
  requireAdminIfAuthEnabled(event.locals);
  return loadWizardProjects(event);
};
