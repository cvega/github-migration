import { fail } from "@sveltejs/kit";
import { MAX_CSV_BYTES } from "$lib/migrate/csv-limits";
import { type GhesDecision, isGhesDecision } from "$lib/migrate/ghes-decisions";
import { configuredGrantSource } from "$lib/server/application/self-service/grants";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { config } from "$lib/server/core/config";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  editIdentityMapping,
  findIdentityMapping,
  removeIdentityMapping,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import {
  type IdentitySourceKind,
  isIdentitySourceKind,
  type ParsedIdentityCsv,
  parseIdentityCsv,
  validateIdentityInput,
} from "$lib/server/migrate/identity-input";
import { isAtlassianAccountId } from "$lib/source/bitbucket-cloud-account";
import { BITBUCKET_CLOUD_API_URL, sourceEditionLabel } from "$lib/source/editions";
import { mappingKey, mappingParts, mappingSource } from "$lib/source/mapping-key";
import { isSourceProvider } from "$lib/source-provider";
import { profileRecords } from "./profile-draft";

const STALE_ROW = "The mapping changed or was removed. Reload before editing.";
const RECLAIM_PROVIDERS = ["github", "bitbucket-server", "gitlab"] as const;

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

function referencedIdentity(
  targetApiUrl: string,
  organization: string,
  sourceKind: string,
  data: FormData,
): string | null {
  const key = String(data.get("sourceKey") ?? "");
  return (
    findIdentityMapping(
      targetApiUrl,
      organization,
      sourceKind,
      key,
      String(data.get("sourceOrigin") ?? ""),
    )?.sourceIdentity ?? null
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
  if (
    !editIdentityMapping(
      target.apiUrl,
      organization,
      sourceKind,
      mapping,
      previous,
      String(data.get("sourceOrigin") ?? ""),
    )
  )
    return fail(409, { error: STALE_ROW });
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_mapping_edited",
    resourceType: "migration_identity",
    resourceId: mapping.sourceIdentity,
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
    !removeIdentityMapping(
      target.apiUrl,
      organization,
      sourceKind,
      sourceIdentity,
      String(data.get("sourceOrigin") ?? ""),
    )
  ) {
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

export function configuredMappingApi(sourceKind: IdentitySourceKind) {
  return sourceKind.startsWith("ghe-migrator:")
    ? configuredGrantSource(sourceKind.includes("gitlab") ? "gitlab" : "bitbucket-server")
    : "";
}

function manualSourceKey(
  api: string,
  kind: IdentitySourceKind,
  target: MappingTarget,
  org: string,
  name: string,
) {
  const key = mappingKey(api, name);
  if (
    api === BITBUCKET_CLOUD_API_URL &&
    kind === "ghe-migrator:bitbucket-server" &&
    !isAtlassianAccountId(name) &&
    !profileRecords(target, org, kind).records.has(key)
  )
    throw new Error("Choose a profiled person or enter an Atlassian account ID.");
  return key;
}

async function submittedMappings(
  data: FormData,
  target: MappingTarget,
  organization: string,
  sourceKind: IdentitySourceKind,
  reclaimOrigin: string,
): Promise<ParsedIdentityCsv | null> {
  const api = configuredMappingApi(sourceKind);
  if (
    data.has("workspace") &&
    data.get("workspace") !== (config.sources.bitbucket.cloudWorkspace() ?? "")
  )
    throw new Error("The configured workspace changed. Reload before saving.");
  if (data.has("source") && (!api || data.get("source") !== mappingSource(sourceKind, api)))
    throw new Error("The configured source changed. Reload before saving.");
  const name = String(data.get("sourceIdentity") ?? "");
  const file = data.get("csv");
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_CSV_BYTES) return null;
    return parseIdentityCsv(
      sourceKind,
      await uploadedCsvText(file),
      api || reclaimOrigin,
      organization,
    );
  }
  const mapping = validateIdentityInput(sourceKind, {
    sourceIdentity: data.has("sourceKey")
      ? (referencedIdentity(target.apiUrl, organization, sourceKind, data) ?? "")
      : sourceKind.startsWith("ghe-migrator:")
        ? manualSourceKey(api, sourceKind, target, organization, name)
        : name,
    targetLogin: String(data.get("targetLogin") ?? ""),
    decision: formDecision(data),
  });
  return { mappings: [mapping], undecided: 0 };
}

function reclaimSource(data: FormData, target: MappingTarget, kind: IdentitySourceKind) {
  const csvOrigin = selectedReclaimOrigin(data, kind);
  if (!data.has("reclaimProvider")) {
    if (!csvOrigin) return { label: null, origin: csvOrigin };
    const provider = RECLAIM_PROVIDERS.find(
      (candidate) => URL.parse(configuredGrantSource(candidate))?.origin === csvOrigin,
    );
    if (!provider) throw new Error("Choose a configured reclaim source.");
    const { label, host } = sourceEditionLabel(provider, csvOrigin);
    return { label: `${label} · ${host}`, origin: csvOrigin };
  }
  const provider = data.get("reclaimProvider");
  if (kind !== "mannequin-login" || target.platform !== "ghec" || !isSourceProvider(provider))
    throw new Error("Choose a configured reclaim source.");
  const api = configuredGrantSource(provider);
  if (
    !api ||
    (csvOrigin && new URL(api).origin !== csvOrigin) ||
    mappingSource(provider, api) !== data.get("reclaimSource") ||
    (data.has("sourceOrigin") && data.get("sourceOrigin") !== new URL(api).origin)
  )
    throw new Error("The configured source changed. Reload before saving.");
  return { label: mappingSource(provider, api), origin: new URL(api).origin };
}

export function selectedReclaimOrigin(params: FormData | URLSearchParams, kind: string): string {
  const origin = String(params.get("csvOrigin") ?? "");
  if (!origin) return "";
  if (
    !kind.startsWith("mannequin-") ||
    !RECLAIM_PROVIDERS.some(
      (provider) => URL.parse(configuredGrantSource(provider))?.origin === origin,
    )
  )
    throw new Error("Choose a configured reclaim source.");
  return origin;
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
    const { label, origin } = reclaimSource(data, target, sourceKind);
    const submitted = await submittedMappings(data, target, organization, sourceKind, origin);
    if (!submitted)
      return fail(400, { error: `CSV files must be ${MAX_CSV_BYTES / 1024} KiB or smaller.` });
    const { mappings, undecided } = submitted;
    saveIdentityMappings(target.apiUrl, organization, sourceKind, mappings, label, origin);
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
    const identity = mappings[0]?.sourceIdentity;
    const saved =
      mappings.length === 1 && identity
        ? `Saved mapping for ${mappingParts(identity)?.name ?? identity}.`
        : `Saved ${mappings.length} mappings.`;
    return {
      success: `${saved}${undecided ? ` ${undecided} left undecided.` : ""}`,
    };
  } catch (error) {
    return fail(400, {
      error: error instanceof Error ? error.message : "Could not save mappings.",
    });
  }
}
