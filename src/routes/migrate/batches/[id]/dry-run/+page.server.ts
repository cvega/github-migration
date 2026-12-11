import { error } from "@sveltejs/kit";
import { loadDryRun } from "$lib/server/application/migrations/batches";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, locals }) => {
  if (locals?.user?.role !== "operator") requireAdminIfAuthEnabled(locals);
  try {
    return loadDryRun(params.id, locals);
  } catch {
    error(404, "Dry run not found");
  }
};
