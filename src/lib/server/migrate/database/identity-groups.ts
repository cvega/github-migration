/**
 * What a GHES name preflight records: the evidence group of each name that
 * already exists on the target, the administrator approval of a group, and
 * whether the source and the instance share a directory. A group only proposes
 * a decision. Nothing here decides a name without a recorded approval, and a
 * decision someone already saved is never replaced. The same-directory group
 * exists only under the statement in force: it is recorded, approved and
 * applied only while the statement is on, and every change of the statement
 * starts it again from nothing.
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
  // Callers group and record inside underSameDirectory, so this only fails on a misuse.
  if (record.group === "same-directory" && !getSameDirectory(record.targetApiUrl).enabled)
    throw new TypeError("Refusing to record a same-directory proposal while the statement is off");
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

/**
 * Who approved each group that applies to work in one organization of a GHES
 * instance. A same-directory approval is in force only while the statement is
 * on, so one that outlived it is never reported or applied.
 */
export function listGroupApprovals(
  targetApiUrl: string,
  targetOrg: string,
): Map<EvidenceGroup, string> {
  const rows = queryAll(
    getDb().prepare(
      `SELECT evidence_group, approved_by FROM ghes_identity_group_approvals AS approval
       WHERE target_api_url = ? AND target_org IN (?, ?)
         AND (evidence_group <> 'same-directory' OR EXISTS (
           SELECT 1 FROM ghes_identity_settings AS setting
           WHERE setting.target_api_url = approval.target_api_url AND setting.same_directory = 1))`,
    ),
    approvalRow,
    targetApiUrl,
    WHOLE_INSTANCE,
    targetOrg,
  );
  return new Map(rows.map((row) => [row.evidence_group, row.approved_by]));
}

export interface GroupApprovalRecord {
  /** Who holds the approval: the first administrator to give it. */
  approvedBy: string;
  /** How many pending members the approval decided. */
  applied: number;
}

/**
 * Records one administrator's approval of a group and applies the group's
 * pending proposals, as one step. The first approval stands: approving an
 * approved group names the administrator who actually decided.
 *
 * The same-directory group is approved only while its statement is on and at
 * the revision the approving review saw; otherwise nothing is written and the
 * result is null. A review left open across a change of the statement would
 * otherwise approve what its administrator never saw, with or without pending
 * members, and later batches would inherit it.
 */
export function approveEvidenceGroup(
  targetApiUrl: string,
  targetOrg: string,
  group: EvidenceGroup,
  approvedBy: string,
  sameDirectoryRevision?: number,
): GroupApprovalRecord | null {
  const db = getDb();
  return db
    .transaction((): GroupApprovalRecord | null => {
      if (group === "same-directory") {
        const statement = getSameDirectory(targetApiUrl);
        if (!statement.enabled || statement.revision !== sameDirectoryRevision) return null;
      }
      db.prepare(
        `INSERT INTO ghes_identity_group_approvals
         (target_api_url, target_org, evidence_group, approved_by, approved_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      ).run(
        targetApiUrl,
        groupScope(group, targetOrg),
        group,
        approvedBy,
        new Date().toISOString(),
      );
      return {
        approvedBy: listGroupApprovals(targetApiUrl, targetOrg).get(group) ?? approvedBy,
        applied: applyGroupProposals(targetApiUrl, targetOrg, group),
      };
    })
    .immediate();
}

/**
 * Saves the proposed decision of every pending member of a group whose
 * approval is in force, naming the administrator on that approval. Without a
 * recorded approval nothing is saved, whoever asks. A member without a
 * proposal, or one someone decided meanwhile, is left as it is.
 */
export function applyGroupProposals(
  targetApiUrl: string,
  targetOrg: string,
  group: EvidenceGroup,
): number {
  const decision = evidenceGroupRule(group).proposal;
  if (decision === null) return 0;
  const db = getDb();
  return db
    .transaction(() => {
      const approvedBy = listGroupApprovals(targetApiUrl, targetOrg).get(group);
      if (approvedBy === undefined) return 0;
      return db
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
    })
    .immediate();
}

const settingsRow = z
  .object({
    same_directory: z.number().int(),
    updated_by: z.string(),
    revision: z.number().int().nonnegative(),
  })
  .describe("GHES identity settings");

export interface SameDirectorySetting {
  enabled: boolean;
  /** Who made the statement in force, or null when nobody has. */
  updatedBy: string | null;
  /**
   * Counts the changes of the statement; 0 until someone makes one. A review
   * names the revision it grouped names by when it approves the group.
   */
  revision: number;
}

/** Whether an administrator said the source and this GHES instance share one directory. */
export function getSameDirectory(targetApiUrl: string): SameDirectorySetting {
  const row = queryOne(
    getDb().prepare(
      `SELECT same_directory, updated_by, revision FROM ghes_identity_settings
       WHERE target_api_url = ?`,
    ),
    settingsRow,
    targetApiUrl,
  );
  return {
    enabled: row?.same_directory === 1,
    updatedBy: row?.updated_by ?? null,
    revision: row?.revision ?? 0,
  };
}

/**
 * Turns the same-directory statement on or off for one instance. Every change
 * is a new revision, withdraws the group's approval and returns its pending
 * members to review, so turning it on again proposes nothing until a check
 * groups names by the new statement and someone approves the group afresh.
 * Decisions already saved stay as they are. Repeating the statement in force
 * changes nothing: it, who made it and its approval stand.
 */
export function setSameDirectory(targetApiUrl: string, enabled: boolean, updatedBy: string): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.transaction(() => {
    if (getSameDirectory(targetApiUrl).enabled === enabled) return;
    db.prepare(
      `INSERT INTO ghes_identity_settings
       (target_api_url, same_directory, updated_by, updated_at, revision)
       VALUES (?, ?, ?, ?, 1)
       ON CONFLICT (target_api_url) DO UPDATE SET same_directory = excluded.same_directory,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at,
         revision = ghes_identity_settings.revision + 1`,
    ).run(targetApiUrl, enabled ? 1 : 0, updatedBy, now);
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
  }).immediate();
}

/**
 * Runs `group` with the statement in force and commits what it records in the
 * same transaction. A check reads both sides for a long time; reading the
 * statement only here means no name is grouped or recorded by a statement
 * that changed meanwhile.
 */
export function underSameDirectory<T>(
  targetApiUrl: string,
  group: (statement: SameDirectorySetting) => T,
): T {
  return getDb()
    .transaction(() => group(getSameDirectory(targetApiUrl)))
    .immediate();
}
