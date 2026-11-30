import { z } from "zod";
import {
  GHES_DECISIONS,
  type GhesDecision,
  isInstanceWideDecision,
} from "$lib/migrate/ghes-decisions";
import { EVIDENCE_GROUPS, type EvidenceGroup } from "$lib/migrate/ghes-evidence";
import { getDb, queryAll, queryOne } from "$lib/server/core/db";
import type { IdentityInput, IdentitySourceKind } from "../identity-input";
import {
  isStorableSourceIdentity,
  sourceIdentityRef,
  sourceIdentityText,
} from "../source-identity";

export interface IdentityMapping {
  targetApiUrl: string;
  /** Null for a GHES user decision, which applies to every organization on the instance. */
  targetOrg: string | null;
  sourceKind: string;
  sourceIdentity: string;
  targetLogin: string | null;
  /** Mannequin mappings are always `map`; only GHES identities may be kept separate. */
  decision: GhesDecision;
  status: "unmapped" | "approved" | "invitation_pending" | "invitation_sent";
  /** The evidence group a GHES name preflight put this identity in; null when none has seen it. */
  evidenceGroup: EvidenceGroup | null;
  /** The login or slug that group proposes; it decides nothing until approved. */
  proposedLogin: string | null;
  /** The administrator who approved the decision; null while undecided or for older rows. */
  approvedBy: string | null;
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
    target_api_url: z.string(),
    target_org: z.string(),
    source_kind: z.string(),
    source_identity: z.string(),
    target_login: z.string().nullable(),
    decision: z.enum(GHES_DECISIONS),
    status: mappingStatus,
    evidence_group: z.enum(EVIDENCE_GROUPS).nullable(),
    proposed_login: z.string().nullable(),
    approved_by: z.string().nullable(),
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

function mapRow(row: z.output<typeof identityMappingRow>): IdentityMapping {
  return {
    targetApiUrl: row.target_api_url,
    targetOrg: row.target_org === WHOLE_INSTANCE ? null : row.target_org,
    sourceKind: row.source_kind,
    sourceIdentity: row.source_identity,
    targetLogin: row.target_login,
    decision: row.decision,
    status: row.status,
    evidenceGroup: row.evidence_group,
    proposedLogin: row.proposed_login,
    approvedBy: row.approved_by,
  };
}

/** The mappings stored under exactly these organizations of one target. */
function storedMappings(targetApiUrl: string, organizations: string[]): IdentityMapping[] {
  const rows = queryAll(
    getDb().prepare(
      `SELECT target_api_url, target_org, source_kind, source_identity, target_login, decision,
              status, evidence_group, proposed_login, approved_by
       FROM migration_identity_mappings
       WHERE target_api_url = ? AND target_org IN (${organizations.map(() => "?").join(", ")})
       ORDER BY source_kind, source_identity`,
    ),
    identityMappingRow,
    targetApiUrl,
    ...organizations,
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
export function listIdentityMappings(targetApiUrl: string, targetOrg: string): IdentityMapping[] {
  return storedMappings(targetApiUrl, [targetOrg, WHOLE_INSTANCE]);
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

/** The stored mapping a form's opaque ref names in this scope, or null when it is gone. */
export function findIdentityMappingByRef(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: string,
  sourceRef: string,
): IdentityMapping | null {
  return (
    listIdentityMappings(targetApiUrl, targetOrg).find(
      (mapping) =>
        mapping.sourceKind === sourceKind &&
        sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity) === sourceRef,
    ) ?? null
  );
}

export function discoverIdentityMapping(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: string,
  sourceIdentity: string,
): void {
  // The exact reported URL is the key; one with credentials in its authority is never persisted.
  if (!isStorableSourceIdentity(sourceKind, sourceIdentity))
    throw new TypeError("Refusing to record an unsafe GHES source identity");
  getDb()
    .prepare(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, status, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'unmapped', ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(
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
  approvedBy?: string | null;
}): boolean {
  return (
    getDb()
      .prepare(
        `UPDATE migration_identity_mappings
         SET target_login = ?, decision = 'map', status = 'approved', approved_by = ?, updated_at = ?
         WHERE target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
         AND status = 'unmapped' AND target_login IS NULL`,
      )
      .run(
        mapping.targetLogin,
        mapping.approvedBy ?? null,
        new Date().toISOString(),
        mapping.targetApiUrl,
        storedScope(mapping.sourceKind, mapping.targetOrg),
        mapping.sourceKind,
        mapping.sourceIdentity,
      ).changes === 1
  );
}

/**
 * Saving never silently replaces a decision; changing one is an explicit edit.
 * Throws when a different target or decision is saved, or an invitation is underway.
 */
function refuseReplacement(
  sourceKind: IdentitySourceKind,
  mapping: IdentityInput,
  current: z.output<typeof savedDecisionRow> | null,
): void {
  if (!current) return;
  const name = sourceIdentityText(sourceKind, mapping.sourceIdentity);
  const changed = current.target_login
    ? current.target_login.toLowerCase() !== mapping.targetLogin.toLowerCase()
      ? "target"
      : current.decision !== (mapping.decision ?? "map")
        ? "decision"
        : null
    : null;
  if (changed) throw new Error(`A different ${changed} is already saved for ${name}.`);
  if (!["unmapped", "approved"].includes(current.status))
    throw new Error(`An invitation for ${name} is already in progress or sent.`);
}

export function saveIdentityMappings(
  targetApiUrl: string,
  targetOrg: string,
  sourceKind: IdentitySourceKind,
  mappings: IdentityInput[],
  approvedBy: string | null = null,
): void {
  const db = getDb();
  const find = db.prepare(
    `SELECT target_login, decision, status FROM migration_identity_mappings
     WHERE target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?`,
  );
  const save = db.prepare(
    `INSERT INTO migration_identity_mappings
     (target_api_url, target_org, source_kind, source_identity, target_login, decision, status,
      approved_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?)
     ON CONFLICT (target_api_url, target_org, source_kind, source_identity)
     DO UPDATE SET target_login = excluded.target_login, decision = excluded.decision,
       status = 'approved', approved_by = excluded.approved_by, updated_at = excluded.updated_at`,
  );
  const scope = storedScope(sourceKind, targetOrg);
  db.transaction(() => {
    for (const mapping of mappings) {
      const current = queryOne(
        find,
        savedDecisionRow,
        targetApiUrl,
        scope,
        sourceKind,
        mapping.sourceIdentity,
      );
      refuseReplacement(sourceKind, mapping, current);
      save.run(
        targetApiUrl,
        scope,
        sourceKind,
        mapping.sourceIdentity,
        mapping.targetLogin,
        mapping.decision ?? "map",
        approvedBy,
        new Date().toISOString(),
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
  approvedBy: string | null = null,
): boolean {
  // The row must still hold the decision the editor showed, so a concurrent change is never overwritten.
  return (
    getDb()
      .prepare(
        `UPDATE migration_identity_mappings
       SET target_login = ?, decision = ?, approved_by = ?, updated_at = ?
       WHERE target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
       AND status = 'approved' AND target_login = ? AND decision = ?`,
      )
      .run(
        mapping.targetLogin,
        mapping.decision ?? "map",
        approvedBy,
        new Date().toISOString(),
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
): boolean {
  const result = getDb()
    .prepare(
      `DELETE FROM migration_identity_mappings
       WHERE target_api_url = ? AND target_org = ? AND source_kind = ? AND source_identity = ?
       AND status IN ('unmapped', 'approved')`,
    )
    .run(targetApiUrl, storedScope(sourceKind, targetOrg), sourceKind, sourceIdentity);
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
       WHERE target_api_url = ? AND target_org = ? AND source_kind = 'mannequin'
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
       ON CONFLICT (target_api_url, target_org, source_kind, source_identity)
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
       WHERE target_api_url = ? AND target_org = ? AND source_kind = 'mannequin'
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
