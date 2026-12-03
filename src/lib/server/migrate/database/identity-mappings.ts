import { z } from "zod";
import {
  GHES_DECISIONS,
  type GhesDecision,
  isInstanceWideDecision,
} from "$lib/migrate/ghes-decisions";
import { getDb, queryAll, queryOne } from "$lib/server/core/db";
import { mappingParts } from "$lib/source/mapping-key";
import type { IdentityInput, IdentitySourceKind } from "../identity-input";
import { isStorableSourceIdentity, sourceIdentityText } from "../source-identity";

export interface IdentityMapping {
  sourceOrigin: string;
  targetApiUrl: string;
  /** Null for a GHES user decision, which applies to every organization on the instance. */
  targetOrg: string | null;
  sourceKind: string;
  sourceIdentity: string;
  sourceLabel?: string | null;
  targetLogin: string | null;
  /** Mannequin mappings are always `map`; only GHES identities may be kept separate. */
  decision: GhesDecision;
  status: "unmapped" | "approved" | "invitation_pending" | "invitation_sent";
}

const IDENTITY_MAPPING_STATUSES = [
  "unmapped",
  "approved",
  "invitation_pending",
  "invitation_sent",
] as const satisfies IdentityMapping["status"][];

const mappingStatus = z.enum(IDENTITY_MAPPING_STATUSES);

const identityMappingRow = z
  .object({
    source_origin: z.string(),
    target_api_url: z.string(),
    target_org: z.string(),
    source_kind: z.string(),
    source_identity: z.string(),
    source_label: z.string().nullable(),
    target_login: z.string().nullable(),
    decision: z.enum(GHES_DECISIONS),
    status: mappingStatus,
  })
  .describe("identity mapping");

const savedDecisionRow = z
  .object({
    target_login: z.string().nullable(),
    decision: z.enum(GHES_DECISIONS),
    status: mappingStatus,
  })
  .describe("identity mapping decision");

/** The stored organization of an instance-wide decision; the schema allows it only for GHES users. */
const WHOLE_INSTANCE = "";

/**
 * The organization a decision of this kind is stored under: every organization
 * on the instance for a GHES user, and the named organization otherwise.
 * Every read and write resolves its scope here, so a caller names the
 * organization it works in and never chooses the scope itself.
 */
function storedScope(sourceKind: string, targetOrg: string): string {
  return isInstanceWideDecision(sourceKind) ? WHOLE_INSTANCE : targetOrg;
}

// GHES keys retain the exact API context. Target-only mannequin decisions have no source.
function mappingOrigin(kind: string, identity: string, sourceApi = "") {
  if (!kind.startsWith("ghe-migrator:")) return sourceApi;
  const parts = mappingParts(identity);
  return parts ? new URL(parts.api).origin : "";
}

function mapRow(row: z.output<typeof identityMappingRow>): IdentityMapping {
  return {
    sourceOrigin: row.source_origin,
    targetApiUrl: row.target_api_url,
    targetOrg: row.target_org === WHOLE_INSTANCE ? null : row.target_org,
    sourceKind: row.source_kind,
    sourceIdentity: row.source_identity,
    ...(row.source_label && { sourceLabel: row.source_label }),
    targetLogin: row.target_login,
    decision: row.decision,
    status: row.status,
  };
}

/** The mappings stored under exactly these organizations of one target. */
function storedMappings(
  targetApiUrl: string,
  organizations: string[],
  origin: string | null = null,
): IdentityMapping[] {
  const rows = queryAll(
    getDb().prepare(
      `SELECT source_origin, target_api_url, target_org, source_kind, source_identity, source_label, target_login, decision, status
       FROM migration_identity_mappings
       WHERE target_api_url = ? AND target_org IN (${organizations.map(() => "?").join(", ")})
       AND (? IS NULL OR source_origin = ?)
       ORDER BY source_kind, source_identity, source_origin`,
    ),
    identityMappingRow,
    targetApiUrl,
    ...organizations,
    origin,
    origin,
  );
  // A GHES key that could not have been recorded, such as one with credentials, is neither shown nor applied.
  return rows
    .filter((row) => isStorableSourceIdentity(row.source_kind, row.source_identity))
    .map(mapRow);
}

/**
 * Every mapping that applies to work in one target organization: its own team
 * merges and mannequins, and the instance's GHES user decisions.
 */
export function listIdentityMappings(
  targetApiUrl: string,
  targetOrg: string,
  origin: string | null = null,
): IdentityMapping[] {
  return storedMappings(targetApiUrl, [targetOrg, WHOLE_INSTANCE], origin);
}

/** The GHES user decisions that apply to every organization on one instance. */
export function listInstanceIdentityMappings(targetApiUrl: string): IdentityMapping[] {
  return storedMappings(targetApiUrl, [WHOLE_INSTANCE]);
}

/** The team merges and mannequin mappings of one organization only. */
export function listOrganizationIdentityMappings(
  targetApiUrl: string,
  targetOrg: string,
): IdentityMapping[] {
  return targetOrg === WHOLE_INSTANCE ? [] : storedMappings(targetApiUrl, [targetOrg]);
}

export function findIdentityMapping(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: string,
  sourceKey: string,
  sourceApi = "",
): IdentityMapping | null {
  return (
    listIdentityMappings(
      targetApiUrl,
      targetOrg,
      mappingOrigin(sourceKind, sourceKey, sourceApi),
    ).find(
      (mapping) => mapping.sourceKind === sourceKind && mapping.sourceIdentity === sourceKey,
    ) ?? null
  );
}

export function discoverIdentityMapping(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: string,
  sourceIdentity: string,
): void {
  if (!isStorableSourceIdentity(sourceKind, sourceIdentity))
    throw new TypeError("Refusing to record an unsafe GHES source identity");
  getDb()
    .prepare(
      `INSERT INTO migration_identity_mappings
       (source_origin, target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, 'unmapped', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
      mappingOrigin(sourceKind, sourceIdentity),
      targetApiUrl,
      storedScope(sourceKind, targetOrg),
      sourceKind,
      sourceIdentity,
      new Date().toISOString(),
    );
}

/**
 * Approve an undecided identity as a verified map. The approval waits on a GHES
 * user lookup, so it applies only while the row is still undecided: a decision
 * saved, edited or removed meanwhile is never replaced or recreated.
 */
export function approvePendingIdentityMapping(mapping: {
  targetApiUrl: string;
  targetOrg: string;
  sourceKind: string;
  sourceIdentity: string;
  targetLogin: string;
}): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE migration_identity_mappings
         SET target_login = ?, decision = 'map', status = 'approved', updated_at = ?
         WHERE source_origin = ? AND target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
         AND status = 'unmapped' AND target_login IS NULL`,
      )
      .run(
        mapping.targetLogin,
        new Date().toISOString(),
        mappingOrigin(mapping.sourceKind, mapping.sourceIdentity),
        mapping.targetApiUrl,
        storedScope(mapping.sourceKind, mapping.targetOrg),
        mapping.sourceKind,
        mapping.sourceIdentity,
      ).changes === 1
  );
}

function checkSavedDecision(
  current: z.output<typeof savedDecisionRow> | null,
  mapping: IdentityInput,
  sourceKind: string,
) {
  // Saving never silently replaces a decision; changing one is an explicit edit.
  const changed = current?.target_login
    ? current.target_login.toLowerCase() !== mapping.targetLogin.toLowerCase()
      ? "target"
      : current.decision !== (mapping.decision ?? "map")
        ? "decision"
        : null
    : null;
  if (changed) {
    throw new Error(
      `A different ${changed} is already saved for ${sourceIdentityText(sourceKind, mapping.sourceIdentity)}.`,
    );
  }
  if (current && !["unmapped", "approved"].includes(current.status)) {
    throw new Error(
      `An invitation for ${sourceIdentityText(sourceKind, mapping.sourceIdentity)} is already in progress or sent.`,
    );
  }
}

export function saveIdentityMappings(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: IdentitySourceKind,
  mappings: IdentityInput[],
  sourceLabel: string | null = null,
  sourceApi = "",
): void {
  const db = getDb();
  const find = db.prepare(
    `SELECT target_login, decision, status FROM migration_identity_mappings
     WHERE source_origin = ? AND target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?`,
  );
  const save = db.prepare(
    `INSERT INTO migration_identity_mappings
     (source_origin, target_api_url, target_org, source_kind, source_identity, source_label, target_login, decision, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)
     ON CONFLICT (source_origin, target_api_url, target_org, source_kind, source_identity)
     DO UPDATE SET source_label = coalesce(source_label, excluded.source_label),
       target_login = excluded.target_login, decision = excluded.decision,
       status = 'approved', updated_at = excluded.updated_at
     ON CONFLICT DO NOTHING`,
  );
  const sourceOrigin = sourceApi ? new URL(sourceApi).origin : "";
  const scope = storedScope(sourceKind, targetOrg);
  db.transaction(() => {
    for (const mapping of mappings) {
      const origin = mappingOrigin(sourceKind, mapping.sourceIdentity, sourceOrigin);
      const current = queryOne(
        find,
        savedDecisionRow,
        origin,
        targetApiUrl,
        scope,
        sourceKind,
        mapping.sourceIdentity,
      );
      checkSavedDecision(current, mapping, sourceKind);
      const result = save.run(
        origin,
        targetApiUrl,
        scope,
        sourceKind,
        mapping.sourceIdentity,
        sourceLabel,
        mapping.targetLogin,
        mapping.decision ?? "map",
        new Date().toISOString(),
      );
      if (!result.changes)
        throw new Error(
          `Mannequin ${mapping.sourceIdentity} is already approved in this organization. Edit the saved mapping to change it.`,
        );
    }
  })();
}

export function editIdentityMapping(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: IdentitySourceKind,
  mapping: IdentityInput,
  previous: { login: string; decision: GhesDecision },
  sourceApi = "",
): boolean {
  // The row must still hold the decision the editor showed, so a concurrent change is never overwritten.
  return (
    getDb()
      .prepare(
        `UPDATE migration_identity_mappings SET target_login = ?, decision = ?, updated_at = ?, reclaim_status = NULL, reclaim_checked_at = NULL
       WHERE source_origin = ? AND target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
       AND status = 'approved' AND target_login = ? AND decision = ?`,
      )
      .run(
        mapping.targetLogin,
        mapping.decision ?? "map",
        new Date().toISOString(),
        mappingOrigin(sourceKind, mapping.sourceIdentity, sourceApi),
        targetApiUrl,
        storedScope(sourceKind, targetOrg),
        sourceKind,
        mapping.sourceIdentity,
        previous.login,
        previous.decision,
      ).changes === 1
  );
}

export function removeIdentityMapping(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: IdentitySourceKind,
  sourceIdentity: string,
  sourceApi = "",
): boolean {
  const result = getDb()
    .prepare(
      `DELETE FROM migration_identity_mappings
       WHERE source_origin = ? AND target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
       AND status IN ('unmapped', 'approved')`,
    )
    .run(
      mappingOrigin(sourceKind, sourceIdentity, sourceApi),
      targetApiUrl,
      storedScope(sourceKind, targetOrg),
      sourceKind,
      sourceIdentity,
    );
  return result.changes === 1;
}

export function markIdentityInvitationSent(mapping: {
  targetApiUrl: string;
  targetOrg: string;
  sourceIdentity: string;
  targetLogin: string;
}): void {
  const result = getDb()
    .prepare(
      `UPDATE migration_identity_mappings SET status = 'invitation_sent', updated_at = ?
       WHERE target_api_url = ? AND target_org = ? AND source_origin = '' AND source_kind = 'mannequin'
       AND source_identity = ? AND target_login = ? AND status = 'invitation_pending'`,
    )
    .run(
      new Date().toISOString(),
      mapping.targetApiUrl,
      mapping.targetOrg,
      mapping.sourceIdentity,
      mapping.targetLogin,
    );
  if (result.changes !== 1)
    throw new Error("Identity mapping changed during invitation submission");
}

export function beginIdentityInvitation(mapping: {
  targetApiUrl: string;
  targetOrg: string;
  sourceIdentity: string;
  targetLogin: string;
}): boolean {
  const result = getDb()
    .prepare(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
       VALUES (?, ?, 'mannequin', ?, ?, 'invitation_pending', ?)
       ON CONFLICT (source_origin, target_api_url, target_org, source_kind, source_identity)
       DO UPDATE SET target_login = excluded.target_login, status = 'invitation_pending',
         updated_at = excluded.updated_at
       WHERE migration_identity_mappings.status IN ('unmapped', 'approved')`,
    )
    .run(
      mapping.targetApiUrl,
      mapping.targetOrg,
      mapping.sourceIdentity,
      mapping.targetLogin,
      new Date().toISOString(),
    );
  return result.changes === 1;
}

export function rejectIdentityInvitation(mapping: {
  targetApiUrl: string;
  targetOrg: string;
  sourceIdentity: string;
  targetLogin: string;
}): void {
  const result = getDb()
    .prepare(
      `UPDATE migration_identity_mappings SET status = 'approved', updated_at = ?
       WHERE target_api_url = ? AND target_org = ? AND source_origin = '' AND source_kind = 'mannequin'
       AND source_identity = ? AND target_login = ? AND status = 'invitation_pending'`,
    )
    .run(
      new Date().toISOString(),
      mapping.targetApiUrl,
      mapping.targetOrg,
      mapping.sourceIdentity,
      mapping.targetLogin,
    );
  if (result.changes !== 1)
    throw new Error("Identity mapping changed during invitation submission");
}
