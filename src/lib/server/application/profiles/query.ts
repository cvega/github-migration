import type { RepoReadinessFilter } from "$lib/server/profile/database/repos";

export function parseProfileDetailOptions(queryParams: URLSearchParams) {
  const page = Math.max(1, Number.parseInt(queryParams.get("page") ?? "1", 10) || 1);
  const readiness = queryParams.get("readiness");
  const readinessFilter: RepoReadinessFilter =
    readiness === "ready" || readiness === "warnings" || readiness === "blockers"
      ? readiness
      : "all";
  return {
    page,
    search: (queryParams.get("search") ?? "").slice(0, 100),
    readiness: readinessFilter,
    analysisRunId: queryParams.get("analysisRunId") ?? undefined,
  };
}
