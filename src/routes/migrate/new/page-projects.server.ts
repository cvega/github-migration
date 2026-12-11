import {
  loadAssignedProjects,
  loadBatchProjects,
} from "$lib/server/application/profiles/batch-projects";
import { safeErrorReason } from "$lib/server/core/safe-error";
import type { PageServerLoad } from "./$types";
import { configuredSources } from "./route-step";

export const loadWizardProjects = async ({
  locals,
  parent,
}: Pick<Parameters<PageServerLoad>[0], "locals" | "parent">) => {
  if (locals.user?.role === "operator")
    return { assignedProjects: loadAssignedProjects(locals.user.id) };
  const sources = configuredSources(await parent());
  try {
    return { batchProjects: loadBatchProjects(sources) };
  } catch (cause) {
    console.error("[migration project picker]", safeErrorReason(cause));
    return { batchProjects: null };
  }
};
