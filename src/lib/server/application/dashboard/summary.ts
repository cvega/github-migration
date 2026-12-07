import { isActiveMigrationState } from "$lib/migration-state";
import { countOwnProfileRuns } from "$lib/server/application/self-service/profiles";
import { listVisibleJobs } from "$lib/server/application/self-service/visible-jobs";
import { getSetupReadiness } from "$lib/server/application/setup";
import { getAuthConfig, getCachedLiveRateLimits, getFormDefaults } from "$lib/server/core/auth";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { config } from "$lib/server/core/config";
import { getCachedGitHubStatus } from "$lib/server/core/github-status";
import { targetVisibility } from "$lib/server/core/target-visibility";
import { getMigrationTargetProfiles } from "$lib/server/core/targets";
import { getRecentActivity } from "$lib/server/migrate/database/events";
import { getActiveMigrationCount, getMigrationCount } from "$lib/server/migrate/database/stats";
import { MAX_CONCURRENT_MIGRATIONS } from "$lib/server/migrate/runs/queue";
import { countProfileRuns } from "$lib/server/profile/database/runs";

export function dashboardSummary(locals: App.Locals) {
  const authEnabled = locals.authEnabled ?? false;
  if (authEnabled && !locals.user) return { authEnabled: true };
  if (locals.user?.role === "operator") {
    const jobs = listVisibleJobs(locals.user.id);
    return {
      authEnabled,
      currentUser: locals.user,
      profileCount: countOwnProfileRuns(locals.user.id),
      migrationCount: jobs.length,
      activeMigrations: jobs.filter((job) => isActiveMigrationState(job.state)).length,
    };
  }

  requireAdminIfAuthEnabled(locals);
  const auth = getAuthConfig();
  const liveRates = getCachedLiveRateLimits();
  const ghStatus = getCachedGitHubStatus();
  if (liveRates.source) auth.source.rateLimitLive = liveRates.source;
  if (liveRates.target) auth.target.rateLimitLive = liveRates.target;

  const setup = getSetupReadiness(true);
  const capabilityFor = (sourceProvider: string, targetProfileId: string) =>
    setup.capabilityReport.migrations.find(
      (capability) =>
        capability.sourceProvider === sourceProvider &&
        capability.targetProfileId === targetProfileId,
    );

  return {
    sourceAuth: auth.source,
    targetAuth: auth.target,
    formDefaults: getFormDefaults(),
    targetProfiles: dashboardTargets(setup),
    activeMigrations: getActiveMigrationCount(),
    migrationCount: getMigrationCount(),
    profileCount: countProfileRuns(),
    maxConcurrent: MAX_CONCURRENT_MIGRATIONS,
    ghStatus,
    recentActivity: getRecentActivity(20),
    authEnabled,
    currentUser: locals.user ?? null,
    setupComplete: setup.complete,
    gitlabSourceApiUrl: setup.gitlabSourceApiUrl,
    gitlabSourceAuthReady: setup.gitlabSourceAuthReady,
    gitlabMigrationReady: capabilityFor("gitlab", "ghec")?.status === "ready",
    gitlabNamespaces: config.sources.gitlab.namespaces(),
    bitbucketSourceApiUrl: setup.bitbucketSourceApiUrl,
    bitbucketSourceAuthReady: setup.bitbucketSourceAuthReady,
    bitbucketMigrationReady: capabilityFor("bitbucket-server", "ghec")?.status === "ready",
    bitbucketProjectKeys: config.sources.bitbucket.projectKeys(),
  };
}

function dashboardTargets(setup: ReturnType<typeof getSetupReadiness>) {
  return getMigrationTargetProfiles().map((profile) => {
    const capabilities = setup.capabilityReport.migrations.filter(
      (capability) => capability.targetProfileId === profile.id,
    );
    return {
      ...profile,
      visibility: targetVisibility(profile),
      capabilities,
      serverMigrationReady: capabilities.some((capability) => capability.status === "ready"),
      executionReady:
        profile.platform === "ghec"
          ? setup.targetAuthReady
          : capabilities.some((capability) => capability.status === "ready"),
      executionReadySources: capabilities
        .filter((capability) => capability.status === "ready")
        .map((capability) => capability.sourceProvider),
    };
  });
}
