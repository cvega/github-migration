import { profileMapping } from "$lib/server/application/dashboard/home";
import {
  cancelAnalysis,
  profileDetail,
  retryAnalysisJob,
  startAnalysis,
} from "$lib/server/application/profiles/detail";
import type { Actions, PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ params, url, locals }) => {
  const detail = profileDetail(params.id, url, locals);
  return { ...detail, profileMapping: profileMapping(detail) };
};

export const actions: Actions = {
  startAnalysis: ({ params, locals }) => {
    return startAnalysis(params.id, locals);
  },
  cancelAnalysis: async ({ params, request, locals }) => {
    return cancelAnalysis(params.id, request, locals);
  },
  retryAnalysisJob: async ({ params, request, locals }) => {
    return retryAnalysisJob(params.id, request, locals);
  },
};
