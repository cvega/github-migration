import { getTargetPlatformPresentation } from "$lib/migration-target";
import { setupRoutes } from "$lib/server/application/dashboard/setup-routes";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { config } from "$lib/server/core/config";
import type { PageServerLoad } from "./$types";
import { setupSourceGroups } from "./setup-sources.server";

export const load: PageServerLoad = async ({ locals, parent }) => {
  requireAdminIfAuthEnabled(locals);

  const { targetProfiles = [], targetAuth } = await parent();
  const groups = setupSourceGroups();
  const connected = new Set(
    groups.flatMap(({ sources }) =>
      sources.filter((source) => source.connected).map(({ id }) => id),
    ),
  );
  return {
    groups,
    connectedCount: connected.size,
    targets: targetProfiles.map((profile) => {
      const { routes, targetIssues } = setupRoutes(profile, profile.capabilities);
      const cloud = profile.platform === "ghec";
      const credential = cloud
        ? targetAuth?.mode === "github-app"
          ? "GitHub App"
          : targetAuth?.hasEnvPat
            ? "Personal access token"
            : "Not configured"
        : config.targets.ghes.configuredAdminToken()
          ? "Site administrator token"
          : "Not configured";
      return {
        id: profile.id,
        title: getTargetPlatformPresentation(profile.platform).displayName,
        host: new URL(profile.apiUrl).host,
        organizations: profile.organizations,
        cloud,
        credential,
        ready: profile.serverMigrationReady,
        targetIssues,
        routes: routes.filter(
          ({ edition, status }) => connected.has(edition) && status !== "unsupported",
        ),
      };
    }),
  };
};
