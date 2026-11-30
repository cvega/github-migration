/**
 * What a GHES name preflight records: the evidence group of each name that
 * already exists on the target, the administrator approval of a group, and
 * whether the source and the instance share a directory. A group only proposes
 * a decision. Nothing here decides a name without a recorded approval, and a
 * decision someone already saved is never replaced.
 */
import { z } from "zod";
import { isInstanceWideDecision } from "$lib/migrate/ghes-decisions";
import { EVIDENCE_GROUPS, type EvidenceGroup, evidenceGroupRule } from "$lib/migrate/ghes-evidence";
import { getDb, queryAll, queryOne } from "$lib/server/core/db";
import { isStorableSourceIdentity } from "../source-identity";

/** The stored organization of a user group and of a user decision: the whole instance. */
const WHOLE_INSTANCE = "";

/** A user group covers the instance; the team group belongs to one organization. */
function groupScope(group: EvidenceGroup, targetOrg: string): string {
  return group === "teams" ? targetOrg : WHOLE_INSTANCE;
}

export interface PreflightRecord {
  targetApiUrl: string;
  targetOrg: string;
  sourceKind: string;
  sourceIdentity: string;
  group: EvidenceGroup;
  /** The login or slug the group proposes, or null when none can be proposed. */
  proposedLogin: string | null;
}

/**
 * Records a name the preflight found as pending in its evidence group. A name
 * that is already pending moves to the group the newest evidence gives it; a
 * decided name keeps its decision and the group it came from.
 */
export function recordPreflightIdentity(record: PreflightRecord): void {
  if (!isStorableSourceIdentity(record.sourceKind, record.sourceIdentity))
    throw new TypeError("Refusing to record an unsafe GHES source identity");
  const scope = isInstanceWideDecision(record.sourceKind) ? WHOLE_INSTANCE : record.targetOrg;
  getDb()
    .prepare(
      `INSERT INTO migration_identity_mappings
       (target_api_url, target_org, source_kind, source_identity, target_login, status,
        evidence_group, proposed_login, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'unmapped', ?, ?, ?)
       ON CONFLICT (target_api_url, target_org, source_kind, source_identity)
       DO UPDATE SET evidence_group = excluded.evidence_group,
         proposed_login = excluded.proposed_login, updated_at = excluded.updated_at
       WHERE migration_identity_mappings.status = 'unmapped'
         AND migration_identity_mappings.target_login IS NULL`,
    )
    .run(
      record.targetApiUrl,
      scope,
      record.sourceKind,
      record.sourceIdentity,
      record.group,
      record.proposedLogin,
      new Date().toISOString(),
    );
}

const approvalRow = z
  .object({ evidence_group: z.enum(EVIDENCE_GROUPS), approved_by: z.string() })
  .describe("evidence group approval");

/** Who approved each group that applies to work in one organization of a GHES instance. */
export function listGroupApprovals(
  targetApiUrl: string,
  targetOrg: string,
): Map<EvidenceGroup, string> {
  const rows = queryAll(
    getDb().prepare(
      `SELECT evidence_group, approved_by FROM ghes_identity_group_approvals
       WHERE target_api_url = ? AND target_org IN (?, ?)`,
    ),
    approvalRow,
    targetApiUrl,
    WHOLE_INSTANCE,
    targetOrg,
  );
  return new Map(rows.map((row) => [row.evidence_group, row.approved_by]));
}

/**
 * Records one administrator's approval of a group and returns who holds it.
 * The first approval stands: approving an approved group changes nothing, so
 * the record always names the administrator who actually decided.
 */
export function approveEvidenceGroup(
  targetApiUrl: string,
  targetOrg: string,
  group: EvidenceGroup,
  approvedBy: string,
): string {
  const scope = groupScope(group, targetOrg);
  getDb()
    .prepare(
      `INSERT INTO ghes_identity_group_approvals
       (target_api_url, target_org, evidence_group, approved_by, approved_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(targetApiUrl, scope, group, approvedBy, new Date().toISOString());
  return listGroupApprovals(targetApiUrl, targetOrg).get(group) ?? approvedBy;
}

/**
 * Saves the proposed decision of every pending member of an approved group,
 * naming the administrator who approved the group. A member without a
 * proposal, or one someone decided meanwhile, is left as it is.
 */
export function applyGroupProposals(
  targetApiUrl: string,
  targetOrg: string,
  group: EvidenceGroup,
  approvedBy: string,
): number {
  const decision = evidenceGroupRule(group).proposal;
  if (decision === null) return 0;
  return getDb()
    .prepare(
      `UPDATE migration_identity_mappings
       SET target_login = proposed_login, decision = ?, status = 'approved', approved_by = ?,
         updated_at = ?
       WHERE target_api_url = ? AND target_org = ? AND evidence_group = ?
         AND status = 'unmapped' AND target_login IS NULL AND proposed_login IS NOT NULL`,
    )
    .run(
      decision,
      approvedBy,
      new Date().toISOString(),
      targetApiUrl,
      groupScope(group, targetOrg),
      group,
    ).changes;
}

const settingsRow = z
  .object({ same_directory: z.number().int(), updated_by: z.string() })
  .describe("GHES identity settings");

export interface SameDirectorySetting {
  enabled: boolean;
  /** Who last set it, or null when nobody has. */
  updatedBy: string | null;
}

/** Whether an administrator said the source and this GHES instance share one directory. */
export function getSameDirectory(targetApiUrl: string): SameDirectorySetting {
  const row = queryOne(
    getDb().prepare(
      "SELECT same_directory, updated_by FROM ghes_identity_settings WHERE target_api_url = ?",
    ),
    settingsRow,
    targetApiUrl,
  );
  return { enabled: row?.same_directory === 1, updatedBy: row?.updated_by ?? null };
}

/**
 * Turns the same-directory statement on or off for one instance. Turning it
 * off withdraws the group's approval and returns its pending members to
 * review, so turning it on again proposes nothing until someone approves the
 * group afresh. Decisions already saved stay as they are.
 */
export function setSameDirectory(targetApiUrl: string, enabled: boolean, updatedBy: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO ghes_identity_settings (target_api_url, same_directory, updated_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (target_api_url) DO UPDATE SET same_directory = excluded.same_directory,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).run(targetApiUrl, enabled ? 1 : 0, updatedBy, now);
    if (enabled) return;
    db.prepare(
      `DELETE FROM ghes_identity_group_approvals
       WHERE target_api_url = ? AND evidence_group = 'same-directory'`,
    ).run(targetApiUrl);
    db.prepare(
      `UPDATE migration_identity_mappings
       SET evidence_group = 'needs-review', proposed_login = NULL, updated_at = ?
       WHERE target_api_url = ? AND evidence_group = 'same-directory'
         AND status = 'unmapped' AND target_login IS NULL`,
    ).run(now, targetApiUrl);
  })();
}
