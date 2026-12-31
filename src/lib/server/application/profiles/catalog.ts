import { error } from "@sveltejs/kit";
import {
  countOwnProfileRuns,
  listOwnProfileRuns,
} from "$lib/server/application/self-service/profiles";
import { getGitHubSourceConfig } from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import { profileQueueStatus } from "$lib/server/profile/database/queue";
import {
  countProfileRuns,
  listProfileRunsWithInventoryCounts,
} from "$lib/server/profile/database/runs";
import { getActiveBitbucketSourceConfig } from "$lib/server/source/bitbucket/config";
import { getGitLabSourceConfig } from "$lib/server/source/gitlab/config";
import type { ProfileSourceConnection } from "$lib/source/editions";

function profileSources(): ProfileSourceConnection[] {
  return (["self-hosted", "cloud"] as const).flatMap((hosting) => {
    const github = getGitHubSourceConfig(hosting);
    const gitlab = getGitLabSourceConfig(hosting);
    const bitbucket = getActiveBitbucketSourceConfig(hosting);
    const sources = [
      { provider: "github", ...github, suggestions: config.sources.github.organizations(hosting) },
      { provider: "gitlab", ...gitlab, suggestions: [] },
      {
        provider: "bitbucket-server",
        ...bitbucket,
        suggestions: config.sources.bitbucket.projectKeys(hosting),
      },
    ] as const;
    return sources
      .filter(({ authAvailable }) => authAvailable)
      .map(({ provider, apiUrl, suggestions }) => ({ provider, apiUrl, suggestions }));
  });
}

const RUNS_PER_PAGE = 10;

export function countVisibleProfiles(locals: App.Locals, query = "") {
  if (locals?.authEnabled && !locals.user) error(401);
  return locals?.user?.role === "operator"
    ? countOwnProfileRuns(locals.user.id, query)
    : countProfileRuns(query);
}

export function profileCatalog(url: URL, locals: App.Locals) {
  if (locals?.authEnabled && !locals.user) error(401);
  const operator = locals?.user?.role === "operator" ? locals.user : null;
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const total = countVisibleProfiles(locals, q);
  const catalogProfileCount = q ? countVisibleProfiles(locals) : total;
  const totalPages = Math.max(1, Math.ceil(total / RUNS_PER_PAGE));
  const requested = Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1;
  const page = Math.min(totalPages, Math.max(1, requested));
  const pagination = { page, totalPages, total, limit: RUNS_PER_PAGE };
  if (operator)
    return {
      runs: listOwnProfileRuns(operator.id, RUNS_PER_PAGE, (page - 1) * RUNS_PER_PAGE, q),
      pagination,
      catalogProfileCount,
      q,
      profileSetup: null,
    };
  return {
    runs: listProfileRunsWithInventoryCounts(RUNS_PER_PAGE, (page - 1) * RUNS_PER_PAGE, q),
    pagination,
    catalogProfileCount,
    q,
    profileSetup: { connections: profileSources(), queue: profileQueueStatus() },
  };
}
