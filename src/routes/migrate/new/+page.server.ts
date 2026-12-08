import { loadBatchProjects } from "$lib/server/application/profiles/batch-projects";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { safeErrorReason } from "$lib/server/core/safe-error";
import type { PageServerLoad } from "./$types";
import { configuredSources } from "./route-step";

export const load: PageServerLoad = async ({ locals, parent }) => {
  requireAdminIfAuthEnabled(locals);
  const sources = configuredSources(await parent());
  try {
    return { batchProjects: loadBatchProjects(sources) };
  } catch (cause) {
    console.error("[migration project picker]", safeErrorReason(cause));
    return { batchProjects: null };
  }
};
