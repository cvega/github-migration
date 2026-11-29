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
  type IdentityInput,
  type IdentitySourceKind,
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

type MappingTarget = NonNullable<ReturnType<typeof getMigrationTargetProfile>>;
const MAX_CSV_BYTES = 256 * 1024;

/** Whether mappings of this identity type may be saved for this target organization. */
function isMappingScope(
  target: MappingTarget,
  organization: string,
  sourceKind: string,
): sourceKind is IdentitySourceKind {
  return (
    target.organizations.includes(organization) &&
    isIdentitySourceKind(sourceKind) &&
    // ghe-migrator identities only apply to GHES imports.
    !(sourceKind.startsWith("ghe-migrator:") && target.platform !== "ghes")
  );
}

/** The form's source identity; Bitbucket parts are turned into the exact identity URL. */
function formSourceIdentity(data: FormData, sourceKind: IdentitySourceKind): string {
  const field = (name: string) => String(data.get(name) ?? "").trim();
  if (sourceKind === "ghe-migrator:bitbucket-server:team" && data.has("projectKey")) {
    return bitbucketGroupIdentity(
      getBitbucketServerSourceConfig().apiUrl,
      field("projectKey"),
      field("groupName"),
    );
  }
  if (sourceKind === "ghe-migrator:bitbucket-server" && data.has("sourceUsername")) {
    return bitbucketUserIdentity(getBitbucketServerSourceConfig().apiUrl, field("sourceUsername"));
  }
  return String(data.get("sourceIdentity") ?? "");
}

/**
 * Every mapping in a nonempty uploaded CSV, or else the single mapping in the form.
 * Returns null for a CSV over the size limit and throws for invalid input.
 */
async function submittedMappings(
  data: FormData,
  sourceKind: IdentitySourceKind,
): Promise<IdentityInput[] | null> {
  const file = data.get("csv");
  if (file instanceof File && file.size > 0) {
    return file.size > MAX_CSV_BYTES ? null : parseIdentityCsv(sourceKind, await file.text());
  }
  return [
    validateIdentityInput(sourceKind, {
      sourceIdentity: formSourceIdentity(data, sourceKind),
      targetLogin: String(data.get("targetLogin") ?? ""),
    }),
  ];
}

export async function saveMappingInput(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "").trim();
  const sourceKind = String(data.get("sourceKind") ?? "");
  if (!target || !isMappingScope(target, organization, sourceKind)) {
    return fail(400, { error: "Choose a configured target, organization, and identity type." });
  }
  try {
    const mappings = await submittedMappings(data, sourceKind);
    if (!mappings) return fail(400, { error: "CSV files must be 256 KiB or smaller." });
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
