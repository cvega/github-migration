import { error, json } from "@sveltejs/kit";
import { MAX_CSV_BYTES, MAX_CSV_ROWS } from "$lib/migrate/csv-limits";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  type IdentityMapping,
  listIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import {
  type IdentityCsvRow,
  type IdentitySourceKind,
  writeIdentityCsv,
} from "$lib/server/migrate/identity-input";
import { exportedSourceIdentity } from "$lib/server/migrate/source-identity";
import { draftCsvRows, profileDraft } from "./profile-draft";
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
 * raw text is a canonical root provider shape and an opaque ref otherwise; the
 * response is never cached and the audit record keeps counts only.
 */
export async function exportMappingsCsv(url: URL, locals: App.Locals): Promise<Response> {
  const targetId = url.searchParams.get("target") ?? "";
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = url.searchParams.get("org") ?? "";
  const sourceKind = url.searchParams.get("sourceKind") ?? "";
  if (!target || !isMappingScope(target, organization, sourceKind))
    error(400, "Choose a configured target, organization, and identity type.");
  const mode = url.searchParams.get("draft");
  let rows: IdentityCsvRow[];
  if (mode !== null) {
    const draft = profileDraft(target, organization, sourceKind);
    if (mode === "summary")
      return json(draft.summary, { headers: { "cache-control": "no-store" } });
    if (!draft.rows.length) error(404, "No profiled identities are available to export.");
    rows = await draftCsvRows(target, organization, sourceKind, draft);
  } else {
    rows = exportedMappings(target, organization, sourceKind).map((mapping) => ({
      ...exportedSourceIdentity(sourceKind, mapping.sourceIdentity),
      targetLogin: mapping.targetLogin,
      decision: mapping.decision,
    }));
  }
  if (rows.length > MAX_CSV_ROWS)
    error(413, `This export exceeds the CSV import limit of ${MAX_CSV_ROWS} mappings.`);
  const csv = writeIdentityCsv(sourceKind, rows, mode !== null);
  if (Buffer.byteLength(csv, "utf8") > MAX_CSV_BYTES)
    error(413, `This export exceeds the CSV import limit of ${MAX_CSV_BYTES / 1024} KiB.`);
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
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${mode === null ? "" : "draft-"}${exportFileName(target, organization, sourceKind)}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
