import { error, fail, isHttpError } from "@sveltejs/kit";
import { MAX_CSV_BYTES } from "$lib/migrate/csv-limits";
import { type GhesDecision, isGhesDecision } from "$lib/migrate/ghes-decisions";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { config } from "$lib/server/core/config";
import { getListedTarget } from "$lib/server/core/target-list";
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
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { mappingKey, mappingParts, mappingSource } from "$lib/source/mapping-key";
import { isSourceProvider } from "$lib/source-provider";
import { configuredMappingSources, selectedGhesSource } from "./mapping-sources";
import { profileRecords } from "./profile-draft";

const STALE_ROW = "The mapping changed or was removed. Reload before editing.";

/**
 * The decision a form names in `field`. A form without one maps, which is all
 * a mannequin or CSV row can do; any other value is refused, never guessed.
 */
function formDecision(data: FormData, field = "decision"): GhesDecision {
  const value = data.get(field);
  if (value === null && !String(data.get("sourceKind")).endsWith(":team")) return "map";
  if (value === null) throw new Error("Choose merge or create for a GHES team.");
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
  const origin = data.get("sourceOrigin");
  const row = findIdentityMapping(
    targetApiUrl,
    organization,
    sourceKind,
    key,
    String(origin ?? ""),
  );
  if (!row || (origin !== null && row.sourceOrigin !== origin)) return null;
  return row.sourceIdentity;
}

export function editSavedMapping(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "");
  const target = targetId ? getListedTarget(targetId) : null;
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
  const target = targetId ? getListedTarget(targetId) : null;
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

export type MappingTarget = NonNullable<ReturnType<typeof getListedTarget>>;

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

function manualSourceKey(
  source: ReturnType<typeof selectedGhesSource>,
  kind: IdentitySourceKind,
  target: MappingTarget,
  org: string,
  name: string,
) {
  const api = source.apiUrl;
  const key = mappingKey(api, name);
  if (
    api === BITBUCKET_CLOUD_API_URL &&
    kind === "ghe-migrator:bitbucket-server" &&
    !isAtlassianAccountId(name) &&
    !profileRecords(target, org, kind, source).records.has(key)
  )
    throw new Error("Choose a profiled person or enter an Atlassian account ID.");
  return key;
}

function submittedSource(data: FormData, sourceKind: IdentitySourceKind) {
  const source = sourceKind.startsWith("ghe-migrator:")
    ? selectedGhesSource(sourceKind, data.get("sourceOrigin"))
    : null;
  const api = source?.apiUrl;
  if (source && data.has("sourceKey") && mappingParts(String(data.get("sourceKey")))?.api !== api)
    throw new Error("Choose a configured source.");
  if (
    data.has("workspace") &&
    data.get("workspace") !== (config.sources.bitbucket.cloudWorkspace() ?? "")
  )
    throw new Error("The configured workspace changed. Reload before saving.");
  if (data.has("source") && (!api || data.get("source") !== mappingSource(sourceKind, api)))
    throw new Error("The configured source changed. Reload before saving.");
  return source;
}

async function submittedMappings(
  data: FormData,
  target: MappingTarget,
  organization: string,
  sourceKind: IdentitySourceKind,
  reclaimOrigin: string,
): Promise<ParsedIdentityCsv | null> {
  const source = submittedSource(data, sourceKind);
  const name = String(data.get("sourceIdentity") ?? "");
  const file = data.get("csv");
  if (file instanceof File && file.size > 0) {
    if (file.size > MAX_CSV_BYTES) return null;
    return parseIdentityCsv(
      sourceKind,
      await uploadedCsvText(file),
      source?.apiUrl ?? reclaimOrigin,
      organization,
    );
  }
  const mapping = validateIdentityInput(sourceKind, {
    sourceIdentity: data.has("sourceKey")
      ? (referencedIdentity(target.apiUrl, organization, sourceKind, data) ?? "")
      : source
        ? manualSourceKey(source, sourceKind, target, organization, name)
        : name,
    targetLogin: String(data.get("targetLogin") ?? ""),
    decision: formDecision(data),
  });
  return { mappings: [mapping], undecided: 0 };
}

function reclaimSource(data: FormData, target: MappingTarget, kind: IdentitySourceKind) {
  const csvSource = selectedCsvSource(data, kind);
  if (!data.has("reclaimProvider")) {
    return { label: csvSource?.label ?? null, origin: csvSource?.origin ?? "" };
  }
  const provider = data.get("reclaimProvider");
  if (kind !== "mannequin-login" || target.platform !== "ghec" || !isSourceProvider(provider))
    throw new Error("Choose a configured reclaim source.");
  const source = configuredMappingSources().find(
    (source) => source.provider === provider && source.origin === data.get("sourceOrigin"),
  );
  if (
    !source ||
    (csvSource && csvSource.origin !== source.origin) ||
    source.label !== data.get("reclaimSource")
  )
    throw new Error("The configured source changed. Reload before saving.");
  return { label: source.label, origin: source.origin };
}

export function selectedReclaimOrigin(params: FormData | URLSearchParams, kind: string): string {
  return selectedCsvSource(params, kind)?.origin ?? "";
}

function selectedCsvSource(params: FormData | URLSearchParams, kind: string) {
  const origin = params.get("csvOrigin");
  if (!origin) return null;
  const source = configuredMappingSources().find((source) => source.origin === origin);
  if (!kind.startsWith("mannequin-") || !source) error(400, "Choose a configured reclaim source.");
  return source;
}

export async function saveMappingInput(data: FormData, locals: App.Locals) {
  const targetId = String(data.get("target") ?? "").trim();
  const target = targetId ? getListedTarget(targetId) : null;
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
      error: isHttpError(error)
        ? error.body.message
        : error instanceof Error
          ? error.message
          : "Could not save mappings.",
    });
  }
}
