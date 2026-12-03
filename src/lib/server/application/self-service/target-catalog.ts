import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { listedOrganizations } from "$lib/server/core/target-list";
import { getMigrationTargetProfiles } from "$lib/server/core/targets";
import { getSourceProviderAdapter } from "$lib/source-provider";

export class TargetCatalogError extends Error {}

export function targetConnections() {
  return getMigrationTargetProfiles().map((target) => {
    const { id, platform, displayName, apiUrl } = target;
    const scopePinned = target.organizations.length > 0;
    return {
      id,
      platform,
      displayName,
      apiUrl,
      scopePinned,
      key: JSON.stringify([id, apiUrl]),
      entries: listedOrganizations(target).map((org) => ({ org, configured: scopePinned })),
    };
  });
}

export function requireTargetConnection(key: string) {
  const connection = targetConnections().find((c) => c.key === key);
  if (!connection)
    throw new TargetCatalogError("That target connection has changed. Reload the list.");
  return connection;
}

export function changeCatalogTarget(
  actorId: string | null,
  key: string,
  input: string,
  add: boolean,
) {
  const org = input.trim();
  if (!getSourceProviderAdapter("github").isValidNamespace(org))
    throw new TargetCatalogError(
      "Enter a GitHub organization login, not a URL or repository name.",
    );
  const db = getDb();
  return db
    .transaction(() => {
      const connection = requireTargetConnection(key);
      if (connection.scopePinned)
        throw new TargetCatalogError("This organization list is set by configuration.");
      const existing = connection.entries.find((e) => e.org.toLowerCase() === org.toLowerCase());
      if (add && existing)
        throw new TargetCatalogError("That organization is already listed on this connection.");
      if (!add && (!existing || existing.configured))
        throw new TargetCatalogError("Only organizations added to this list can be removed here.");
      const identity = [connection.id, connection.apiUrl, existing?.org ?? org] as const;
      if (add) {
        db.query(
          "INSERT INTO target_organizations (target_profile_id,target_api_url,organization) VALUES (?,?,?)",
        ).run(...identity);
      } else {
        if (
          db
            .query(`SELECT 1 FROM self_service_routes r JOIN self_service_grants g ON g.route_id=r.id
          WHERE r.target_profile_id=? AND r.target_api_url=? AND r.target_org=? COLLATE NOCASE LIMIT 1`)
            .get(...identity)
        )
          throw new TargetCatalogError(
            "Remove user mappings for this target before removing the organization.",
          );
        db.query(
          "DELETE FROM target_organizations WHERE target_profile_id=? AND target_api_url=? AND organization=?",
        ).run(...identity);
      }
      recordAuditEvent({
        actorUserId: actorId,
        action: add ? "target.listed" : "target.unlisted",
        resourceType: "target",
        metadata: {
          targetProfileId: connection.id,
          targetApiUrl: connection.apiUrl,
          organization: org,
        },
      });
    })
    .immediate();
}
