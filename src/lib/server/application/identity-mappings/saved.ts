import { fail } from "@sveltejs/kit";
import { MAX_CSV_BYTES } from "$lib/migrate/csv-limits";
import { type GhesDecision, isGhesDecision } from "$lib/migrate/ghes-decisions";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  editIdentityMapping,
  findIdentityMappingByRef,
  listIdentityMappings,
  removeIdentityMapping,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import {
  bitbucketGroupIdentity,
  bitbucketUserIdentity,
  type IdentitySourceKind,
  isIdentitySourceKind,
  type ParsedIdentityCsv,
  parseIdentityCsv,
  validateIdentityInput,
} from "$lib/server/migrate/identity-input";
import { sourceIdentityAuditId, sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { getBitbucketServerSourceConfig } from "$lib/server/source/bitbucket/config";

import { profileDraftRefs } from "./profile-draft";

const STALE_ROW = "The mapping changed or was removed. Reload before editing.";

/**
 * The decision a form names in `field`. A form without one maps, which is all
 * a mannequin or CSV row can do; any other value is refused, never guessed.
 */
function formDecision(data: FormData, field = "decision"): GhesDecision {
  const value = data.get(field);
  if (value === null) return "map";
  if (!isGhesDecision(value)) throw new Error("Choose map or keep separate.");
  return value;
}

/** The stored key a form's opaque `sourceRef` names; forms never carry the key itself. */
function referencedIdentity(
  targetApiUrl: string,
  organization: string,
  sourceKind: string,
  data: FormData,
): string | null {
  const ref = String(data.get("sourceRef") ?? "");
  return (
    findIdentityMappingByRef(targetApiUrl, organization, sourceKind, ref)?.sourceIdentity ?? null
  );
}

export function editSavedMapping(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "");
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "");
  const sourceKind = String(data.get("sourceKind") ?? "");
  if (!target?.organizations.includes(organization) || !isIdentitySourceKind(sourceKind))
    return fail(400, { error: "Choose a configured target and saved mapping." });
  const sourceIdentity = referencedIdentity(target.apiUrl, organization, sourceKind, data);
  if (sourceIdentity === null) return fail(409, { error: STALE_ROW });
  let mapping: ReturnType<typeof validateIdentityInput>;
  let previous: { login: string; decision: GhesDecision };
  try {
    mapping = validateIdentityInput(sourceKind, {
      sourceIdentity,
      targetLogin: String(data.get("targetLogin") ?? ""),
      decision: formDecision(data),
    });
    previous = {
      login: String(data.get("previousLogin") ?? ""),
      decision: formDecision(data, "previousDecision"),
    };
  } catch (error) {
    return fail(400, { error: error instanceof Error ? error.message : "Invalid mapping." });
  }
  if (!editIdentityMapping(target.apiUrl, organization, sourceKind, mapping, previous))
    return fail(409, { error: STALE_ROW });
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_edited",
    resourceType: "migration_identity",
    resourceId: sourceIdentityAuditId(sourceKind, mapping.sourceIdentity),
    metadata: {
      targetProfileId: target.id,
      organization,
      sourceKind,
      previous: previous.login,
      previousDecision: previous.decision,
      targetLogin: mapping.targetLogin,
      decision: mapping.decision ?? "map",
    },
  });
  return { success: "Mapping updated. Existing GitHub invitations are unchanged." };
}

export function removeSavedMapping(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getMigrationTargetProfile(targetId) : null;
  const organization = String(data.get("organization") ?? "").trim();
  const sourceKind = String(data.get("sourceKind") ?? "");
  if (!target?.organizations.includes(organization) || !isIdentitySourceKind(sourceKind)) {
    return fail(400, { error: "Choose a configured target and saved mapping." });
  }
  const sourceIdentity = referencedIdentity(target.apiUrl, organization, sourceKind, data);
  if (
    sourceIdentity === null ||
    !removeIdentityMapping(target.apiUrl, organization, sourceKind, sourceIdentity)
  ) {
    return fail(409, { error: "The mapping no longer exists or cannot be removed." });
  }
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_removed",
    resourceType: "migration_identity",
    resourceId: sourceIdentityAuditId(sourceKind, sourceIdentity),
    metadata: { targetProfileId: target.id, organization, sourceKind },
  });
  return { success: "Mapping removed. Existing GitHub invitations are unchanged." };
}

export type MappingTarget = NonNullable<ReturnType<typeof getMigrationTargetProfile>>;

/** Whether mappings of this identity type may be saved or exported for this target organization. */
export function isMappingScope(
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

/**
 * The form's source identity: the stored key a pending row's ref names, the
 * exact identity URL built from Bitbucket parts, or the entered identity.
 */
function formSourceIdentity(
  data: FormData,
  target: MappingTarget,
  organization: string,
  sourceKind: IdentitySourceKind,
): string {
  // Parts of a key are used as entered; padded parts are refused when the key is built.
  const field = (name: string) => String(data.get(name) ?? "");
  if (data.has("sourceRef")) {
    const key = referencedIdentity(target.apiUrl, organization, sourceKind, data);
    if (key === null) throw new Error(STALE_ROW);
    return key;
  }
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

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * The uploaded CSV as text. Its fields become exact keys, so invalid UTF-8 is
 * refused instead of replaced; a leading BOM is dropped, as File#text did.
 * The message never includes the file's contents.
 */
async function uploadedCsvText(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new Error("The CSV file is not valid UTF-8 text. Nothing was saved.");
  }
}

/**
 * Every decision in a nonempty uploaded CSV, or else the single mapping in the
 * form. An exported `ref:` resolves only to a row listed in this same target,
 * organization and identity type. Returns null for a CSV over the size limit
 * and throws for invalid input.
 */
async function submittedMappings(
  data: FormData,
  target: MappingTarget,
  organization: string,
  sourceKind: IdentitySourceKind,
): Promise<ParsedIdentityCsv | null> {
  const file = data.get("csv");
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_CSV_BYTES) return null;
    let savedRefs: Map<string, string> | undefined;
    let draftRefs: Map<string, string> | undefined;
    return parseIdentityCsv(sourceKind, await uploadedCsvText(file), (ref) => {
      savedRefs ??= new Map(
        listIdentityMappings(target.apiUrl, organization)
          .filter((mapping) => mapping.sourceKind === sourceKind)
          .map((mapping) => [
            sourceIdentityRef(sourceKind, mapping.sourceIdentity),
            mapping.sourceIdentity,
          ]),
      );
      const key = savedRefs.get(ref);
      if (key !== undefined) return key;
      draftRefs ??= profileDraftRefs(target, organization, sourceKind);
      return draftRefs.get(ref) ?? null;
    });
  }
  const mapping = validateIdentityInput(sourceKind, {
    sourceIdentity: formSourceIdentity(data, target, organization, sourceKind),
    targetLogin: String(data.get("targetLogin") ?? ""),
    decision: formDecision(data),
  });
  return { mappings: [mapping], undecided: 0 };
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
    const submitted = await submittedMappings(data, target, organization, sourceKind);
    if (!submitted)
      return fail(400, { error: `CSV files must be ${MAX_CSV_BYTES / 1024} KiB or smaller.` });
    const { mappings, undecided } = submitted;
    saveIdentityMappings(target.apiUrl, organization, sourceKind, mappings);
    recordOperatorAuditEvent(locals, {
      action: "migration.identity_mappings_saved",
      resourceType: "migration_identity",
      resourceId: organization,
      metadata: {
        targetProfileId: target.id,
        organization,
        sourceKind,
        count: mappings.length,
        separate: mappings.filter((mapping) => mapping.decision === "separate").length,
        undecided,
      },
    });
    return {
      success: `Saved ${mappings.length} mapping(s).${undecided ? ` ${undecided} left undecided.` : ""}`,
    };
  } catch (error) {
    return fail(400, {
      error: error instanceof Error ? error.message : "Could not save mappings.",
    });
  }
}
