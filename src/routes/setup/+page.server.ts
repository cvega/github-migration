import { fail } from "@sveltejs/kit";
import { getTargetPlatformPresentation } from "$lib/migration-target";
import { setupRoutes } from "$lib/server/application/dashboard/setup-routes";
import {
  changeCatalogTarget,
  requireTargetConnection,
  TargetCatalogError,
} from "$lib/server/application/self-service/target-catalog";
import { requireAdmin, requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { config } from "$lib/server/core/config";
import { listedOrganizations } from "$lib/server/core/target-list";
import { credentialAdministrationError, pickerTarget } from "$lib/server/core/target-organizations";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { getSourceProviderAdapter } from "$lib/source-provider";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";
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
    targets: await Promise.all(
      targetProfiles.map(async (profile) => {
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
          key: JSON.stringify([profile.id, profile.apiUrl]),
          pinned: profile.organizations.length > 0,
          setting: cloud ? "GHEC_TARGET_ORGS" : "GHES_TARGET_ORGS",
          organizations: listedOrganizations(profile),
          suggestions:
            !profile.organizations.length && locals.user?.role === "admin"
              ? (await pickerTarget(profile)).organizations
              : [],
          cloud,
          credential,
          ready: profile.serverMigrationReady,
          targetIssues,
          routes: routes.filter(
            ({ edition, status }) => connected.has(edition) && status !== "unsupported",
          ),
        };
      }),
    ),
  };
};

async function edit({ request, locals }: RequestEvent, add: boolean) {
  const actor = requireAdmin(locals);
  const fields = await request.formData();
  const key = String(fields.get("connection") ?? "");
  const org = String(fields.get("org") ?? "").trim();
  try {
    const connection = requireTargetConnection(key);
    if (
      add &&
      !connection.scopePinned &&
      getSourceProviderAdapter("github").isValidNamespace(org)
    ) {
      const message = await credentialAdministrationError(
        requireMigrationTargetProfile(connection.id),
        org,
      );
      if (message) return fail(400, { key, error: message });
    }
    changeCatalogTarget(actor.id, key, org, add);
    return { key, success: add ? "Organization added." : "Organization removed." };
  } catch (cause) {
    if (cause instanceof TargetCatalogError) return fail(400, { key, error: cause.message });
    throw cause;
  }
}

export const actions = {
  add: (event) => edit(event, true),
  remove: (event) => edit(event, false),
} satisfies Actions;
