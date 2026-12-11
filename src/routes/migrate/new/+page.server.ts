import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";
import { loadWizardProjects } from "./page-projects.server";

export const load: PageServerLoad = (event) => {
  if (event.locals.user?.role !== "operator") requireAdminIfAuthEnabled(event.locals);
  return loadWizardProjects(event);
};
