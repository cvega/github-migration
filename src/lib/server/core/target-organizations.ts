import type { CreateMigrationRequest } from "$lib/migrate/types";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { createSingleClient } from "./github";
import { migrationTargetAuth, requireMigrationTargetProfile } from "./targets";

type Destination = Pick<
  CreateMigrationRequest,
  "targetOrg" | "targetProfileId" | "targetToken" | "targetApp"
>;

async function administeredOrganizations(
  target: MigrationTargetProfile,
  cursor: number,
  signal: AbortSignal,
  destination?: Destination,
) {
  const org = destination?.targetOrg;
  const auth = migrationTargetAuth(target, destination);
  const client = createSingleClient(auth, target.apiUrl);
  const request = { signal };
  const end = (organizations: string[]) => ({ organizations, next: null });
  if (target.platform === "ghes") {
    const user = await client.users.getAuthenticated({ request });
    if (!user.data.site_admin) return end([]);
    if (org) return end([(await client.orgs.get({ org, request })).data.login]);
    const { data, headers } = await client.orgs.list({ since: cursor, per_page: 100, request });
    return {
      organizations: data.map((o) => o.login),
      next: headers.link?.includes('rel="next"') ? (data.at(-1)?.id ?? null) : null,
    };
  }
  if (auth.appId) {
    const { data } = await client.apps.getInstallation({
      installation_id: auth.installationId,
      request,
    });
    const account = data.account;
    return end(
      data.target_type === "Organization" &&
        !data.suspended_at &&
        account &&
        "login" in account &&
        data.permissions.organization_administration === "write"
        ? [account.login]
        : [],
    );
  }
  const { data, headers } = org
    ? await client.orgs.getMembershipForAuthenticatedUser({ org, request })
    : await client.orgs.listMembershipsForAuthenticatedUser({
        state: "active",
        page: cursor + 1,
        per_page: 100,
        request,
      });
  if (!headers["x-oauth-scopes"]?.split(/,\s*/).includes("admin:org")) return end([]);
  const memberships = Array.isArray(data) ? data : [data];
  return {
    organizations: memberships
      .filter((m) => m.state === "active" && m.role === "admin")
      .map((m) => m.organization.login),
    next: headers.link?.includes('rel="next"') ? cursor + 1 : null,
  };
}

export function targetOrganizationPage(
  target: MigrationTargetProfile,
  cursor: number,
  signal: AbortSignal,
) {
  return target.organizations.length
    ? { organizations: target.organizations, next: null }
    : administeredOrganizations(target, cursor, signal);
}

export async function pickerTarget<T extends MigrationTargetProfile>(target: T): Promise<T> {
  const organizations: string[] = [];
  let cursor: number | null = 0;
  const signal = AbortSignal.timeout(12000);
  try {
    do {
      const page = await targetOrganizationPage(target, cursor, signal);
      organizations.push(...page.organizations);
      cursor = page.next;
    } while (cursor !== null);
    return { ...target, organizations };
  } catch {
    // Keep the existing manual entry fallback. Submission always checks the credential.
    return target;
  }
}

export async function targetAdministrationError(destination: Destination) {
  const target = requireMigrationTargetProfile(destination.targetProfileId);
  const org = destination.targetOrg;
  const matches = (login: string) => login.toLowerCase() === org.toLowerCase();
  if (target.organizations.length && !target.organizations.some(matches))
    return `Target organization '${org}' is not configured for this target.`;
  try {
    const signal = AbortSignal.timeout(12000);
    const { organizations } = await administeredOrganizations(target, 0, signal, destination);
    if (organizations.some(matches)) return null;
  } catch {
    // Failed reads cannot authorize an export. Never expose raw provider errors.
  }
  const permission =
    target.platform === "ghes"
      ? "GHES site administrator access"
      : "active organization ownership with admin:org scope or an App installation with organization administration write permission";
  return `Cannot verify ${permission} for target organization '${org}'.`;
}
