import { error } from "@sveltejs/kit";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  type IdentityMapping,
  listIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { type IdentitySourceKind, writeIdentityCsv } from "$lib/server/migrate/identity-input";
import { exportedSourceIdentity, sourceIdentityText } from "$lib/server/migrate/source-identity";
import { isMappingScope, type MappingTarget } from "./saved";

/**
 * The rows Mappings lists for one identity type in this scope: approved
 * decisions, and GHES identities still waiting for one. Invitations in
 * progress stay on the attribution flow and are not exported.
 */
function exportedMappings(
  target: MappingTarget,
  organization: string,
  sourceKind: IdentitySourceKind,
): IdentityMapping[] {
  return listIdentityMappings(target.apiUrl, organization).filter(
    (mapping) =>
      mapping.sourceKind === sourceKind &&
      (mapping.status === "approved" ||
        (mapping.status === "unmapped" && sourceKind.startsWith("ghe-migrator:"))),
  );
}

/** A download name from configured, non-secret scope names, reduced to safe filename characters. */
function exportFileName(target: MappingTarget, organization: string, sourceKind: string): string {
  const part = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, "-");
  const kind = sourceKind.replace(/^ghe-migrator:/, "").replace(/:team$/, "-teams");
  return `mappings-${part(new URL(target.webUrl).host)}-${part(organization)}-${part(kind)}.csv`;
}

/**
 * The Mappings CSV for one target, organization and identity type, as an
 * administrator's download. It is the only place stored keys leave SQLite
 * other than the map sent to ghe-migrator, so it writes a key only where its
 * recognized shape cannot carry a token and an opaque ref otherwise; the
 * response is never cached and the audit record keeps counts only.
 */
export function exportMappingsCsv(url: URL, locals: App.Locals): Response {
  const targetId = url.searchParams.get("target") ?? "";
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = url.searchParams.get("org") ?? "";
  const sourceKind = url.searchParams.get("sourceKind") ?? "";
  if (!target || !isMappingScope(target, organization, sourceKind))
    error(400, "Choose a configured target, organization, and identity type.");
  const rows = exportedMappings(target, organization, sourceKind).map((mapping) => ({
    sourceIdentity: exportedSourceIdentity(sourceKind, mapping.sourceIdentity),
    targetLogin: mapping.targetLogin,
    decision: mapping.decision,
    source: sourceIdentityText(sourceKind, mapping.sourceIdentity),
  }));
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mappings_exported",
    resourceType: "migration_identity",
    resourceId: organization,
    metadata: {
      targetProfileId: target.id,
      organization,
      sourceKind,
      count: rows.length,
      pending: rows.filter((row) => row.targetLogin === null).length,
      byRef: rows.filter((row) => row.sourceIdentity.startsWith("ref:")).length,
    },
  });
  return new Response(writeIdentityCsv(sourceKind, rows), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${exportFileName(target, organization, sourceKind)}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
