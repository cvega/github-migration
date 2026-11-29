import { fail } from "@sveltejs/kit";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  editIdentityMapping,
  removeIdentityMapping,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import {
  bitbucketGroupIdentity,
  bitbucketUserIdentity,
  isIdentitySourceKind,
  parseIdentityCsv,
  validateIdentityInput,
} from "$lib/server/migrate/identity-input";
import { getBitbucketServerSourceConfig } from "$lib/server/source/bitbucket/config";

export function editSavedMapping(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "");
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "");
  const sourceKind = String(data.get("sourceKind") ?? "");
  if (!target?.organizations.includes(organization) || !isIdentitySourceKind(sourceKind))
    return fail(400, { error: "Choose a configured target and saved mapping." });
  let mapping: ReturnType<typeof validateIdentityInput>;
  try {
    mapping = validateIdentityInput(sourceKind, {
      sourceIdentity: String(data.get("sourceIdentity") ?? ""),
      targetLogin: String(data.get("targetLogin") ?? ""),
    });
  } catch (error) {
    return fail(400, { error: error instanceof Error ? error.message : "Invalid mapping." });
  }
  const previous = String(data.get("previousLogin") ?? "");
  if (!editIdentityMapping(target.apiUrl, organization, sourceKind, mapping, previous))
    return fail(409, { error: "The mapping changed or was removed. Reload before editing." });
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_edited",
    resourceType: "migration_identity",
    resourceId: mapping.sourceIdentity,
    metadata: {
      targetProfileId: target.id,
      organization,
      sourceKind,
      previous,
      targetLogin: mapping.targetLogin,
    },
  });
  return { success: "Mapping updated. Existing GitHub invitations are unchanged." };
}

export function removeSavedMapping(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "").trim();
  const sourceKind = String(data.get("sourceKind") ?? "");
  const sourceIdentity = String(data.get("sourceIdentity") ?? "");
  if (!target?.organizations.includes(organization) || !isIdentitySourceKind(sourceKind)) {
    return fail(400, { error: "Choose a configured target and saved mapping." });
  }
  if (!removeIdentityMapping(target.apiUrl, organization, sourceKind, sourceIdentity)) {
    return fail(409, { error: "The mapping no longer exists or cannot be removed." });
  }
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_removed",
    resourceType: "migration_identity",
    resourceId: sourceIdentity,
    metadata: { targetProfileId: target.id, organization, sourceKind },
  });
  return { success: "Mapping removed. Existing GitHub invitations are unchanged." };
}

export async function saveMappingInput(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "").trim();
  const sourceKind = String(data.get("sourceKind") ?? "");
  if (
    !target?.organizations.includes(organization) ||
    !isIdentitySourceKind(sourceKind) ||
    (sourceKind.startsWith("ghe-migrator:") && target.platform !== "ghes")
  ) {
    return fail(400, { error: "Choose a configured target, organization, and identity type." });
  }
  try {
    const file = data.get("csv");
    const isCsv = file instanceof File && file.size > 0;
    if (isCsv && file.size > 256 * 1024)
      return fail(400, { error: "CSV files must be 256 KiB or smaller." });
    const mappings = isCsv
      ? parseIdentityCsv(sourceKind, await file.text())
      : [
          validateIdentityInput(sourceKind, {
            sourceIdentity:
              sourceKind === "ghe-migrator:bitbucket-server:team" && data.has("projectKey")
                ? bitbucketGroupIdentity(
                    getBitbucketServerSourceConfig().apiUrl,
                    String(data.get("projectKey") ?? "").trim(),
                    String(data.get("groupName") ?? "").trim(),
                  )
                : sourceKind === "ghe-migrator:bitbucket-server" && data.has("sourceUsername")
                  ? bitbucketUserIdentity(
                      getBitbucketServerSourceConfig().apiUrl,
                      String(data.get("sourceUsername") ?? "").trim(),
                    )
                  : String(data.get("sourceIdentity") ?? ""),
            targetLogin: String(data.get("targetLogin") ?? ""),
          }),
        ];
    saveIdentityMappings(target.apiUrl, organization, sourceKind, mappings);
    recordOperatorAuditEvent(locals, {
      action: "migration.identity_mappings_saved",
      resourceType: "migration_identity",
      resourceId: organization,
      metadata: { targetProfileId: target.id, organization, sourceKind, count: mappings.length },
    });
    return {
      success: `Saved ${mappings.length} mapping(s).`,
    };
  } catch (error) {
    return fail(400, {
      error: error instanceof Error ? error.message : "Could not save mappings.",
    });
  }
}
