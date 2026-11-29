import { fetchLiveRateLimits } from "$lib/server/core/auth";
import { fetchGitHubStatus } from "$lib/server/core/github-status";
import { getActiveMigrationCount, getMigrationCount } from "$lib/server/migrate/database/stats";
import { countProfileRuns } from "$lib/server/profile/database/runs";

export async function dashboardStatus() {
  const [liveRates, ghStatus] = await Promise.all([fetchLiveRateLimits(), fetchGitHubStatus()]);
  return {
    source: liveRates.source,
    target: liveRates.target,
    activeMigrations: getActiveMigrationCount(),
    migrationCount: getMigrationCount(),
    profileCount: countProfileRuns(),
    ghStatus,
  };
}
