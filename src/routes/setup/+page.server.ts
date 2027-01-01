import { fail } from "@sveltejs/kit";
import { getTargetPlatformPresentation } from "$lib/migration-target";
import { setupRoutes } from "$lib/server/application/dashboard/setup-routes";
import {
  changeCatalogTarget,
  requireTargetConnection,
  TargetCatalogError,
} from "$lib/server/application/self-service/target-catalog";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { readSamlSetup } from "$lib/server/core/auth/saml-setup";
import { config } from "$lib/server/core/config";
import { peopleWhoLeftPolicy, savePeopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import { listedOrganizations } from "$lib/server/core/target-list";
import { credentialAdministrationError, pickerTarget } from "$lib/server/core/target-organizations";
import { saveTargetVisibility, VisibilityError } from "$lib/server/core/target-visibility";
import { requireMigrationTargetProfile } from "$lib/server/core/targets";
import { getSourceProviderAdapter } from "$lib/source-provider";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";
import { setupSourceGroups } from "./setup-sources.server";

const settingWords: Record<string, string> = {
  GITHUB: "GitHub",
  GITLAB: "GitLab",
  BITBUCKET: "Bitbucket",
  GHEC: "GHEC",
  GHES: "GHES",
  SSH: "SSH",
  URL: "URL",
  ID: "ID",
  SHA256: "SHA256",
  APP: "App",
  DIR: "directory",
  "*": "settings",
};

function setupIssueText(issue: string) {
  return issue
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+(?:_\*)?(?![A-Z0-9_])/g, (setting) =>
      setting
        .split("_")
        .map((word) => settingWords[word] ?? word.toLowerCase())
        .join(" "),
    )
    .replace(/^[a-z]/, (letter) => letter.toUpperCase());
}

export const load: PageServerLoad = async ({ locals, parent, url }) => {
  requireAdminIfAuthEnabled(locals);

  const { targetProfiles = [], targetAuth } = await parent();
  const groups = setupSourceGroups();
  const connected = new Set(groups.flatMap(({ sources }) => sources.map(({ id }) => id)));
  return {
    samlSetup: locals.authEnabled ? readSamlSetup(null) : null,
    samlTestAttempt: url.searchParams.get("samlTest"),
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
          visibility: profile.visibility,
          peopleWhoLeft: cloud ? null : peopleWhoLeftPolicy(profile),
          pinned: profile.organizations.length > 0,
          organizations: listedOrganizations(profile),
          suggestions: !profile.organizations.length
            ? (await pickerTarget(profile)).organizations
            : [],
          cloud,
          credential,
          ready: profile.serverMigrationReady,
          targetIssues: targetIssues.map(setupIssueText),
          routes: routes
            .filter(({ edition, status }) => connected.has(edition) && status !== "unsupported")
            .map((route) => ({ ...route, issues: route.issues.map(setupIssueText) })),
        };
      }),
    ),
  };
};

async function edit({ request, locals }: RequestEvent, add: boolean) {
  requireAdminIfAuthEnabled(locals);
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
    changeCatalogTarget(locals.user?.id ?? null, key, org, add);
    return { key, success: add ? "Organization added." : "Organization removed." };
  } catch (cause) {
    if (cause instanceof TargetCatalogError) return fail(400, { key, error: cause.message });
    throw cause;
  }
}

export const actions = {
  async peopleWhoLeft({ request, locals }) {
    requireAdminIfAuthEnabled(locals);
    const fields = await request.formData();
    const connection = String(fields.get("connection") ?? "");
    const key = `peopleWhoLeft:${connection}`;
    try {
      const target = requireTargetConnection(connection);
      if (target.platform !== "ghes")
        return fail(400, { key, error: "Choose a GitHub Enterprise Server target." });
      if (!savePeopleWhoLeftPolicy(target, fields.get("policy")))
        return fail(400, { key, error: "Choose how to map people who left." });
      return { key, success: "Setting saved." };
    } catch (error) {
      if (error instanceof TargetCatalogError) return fail(400, { key, error: error.message });
      throw error;
    }
  },
  async visibility({ request, locals }) {
    requireAdminIfAuthEnabled(locals);
    const fields = await request.formData();
    const key = String(fields.get("connection") ?? "");
    try {
      saveTargetVisibility(
        requireTargetConnection(key),
        fields.getAll("allowed"),
        fields.get("preselected"),
      );
      return { key: `visibility:${key}`, success: "Visibility saved." };
    } catch (error) {
      if (error instanceof TargetCatalogError || error instanceof VisibilityError)
        return fail(400, { key: `visibility:${key}`, error: error.message });
      throw error;
    }
  },
  add: (event) => edit(event, true),
  remove: (event) => edit(event, false),
} satisfies Actions;
