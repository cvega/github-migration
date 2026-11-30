/**
 * Decisions an administrator makes from the review stage: approving an
 * evidence group, deciding or overriding one name, and saying that the source
 * and a GHES instance share a directory. Every decision records who made it.
 * A group approval applies only the proposals the preflight recorded, and a
 * single decision never replaces a different one that was saved meanwhile.
 * The same-directory group is approved only for the statement its review saw.
 */
import { fail } from "@sveltejs/kit";
import { type GhesDecision, isGhesDecision } from "$lib/migrate/ghes-decisions";
import {
  type EvidenceGroup,
  evidenceGroupRule,
  isEvidenceGroup,
  type PreflightDecision,
} from "$lib/migrate/ghes-evidence";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  approveEvidenceGroup,
  setSameDirectory,
} from "$lib/server/migrate/database/identity-groups";
import {
  editIdentityMapping,
  findIdentityMappingByRef,
  type IdentityMapping,
  listIdentityMappings,
  saveIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { isIdentitySourceKind, validateIdentityInput } from "$lib/server/migrate/identity-input";
import { sourceIdentityAuditId, sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { type OperationResult, operationResult } from "../operation-result";
import { approverName } from "./approver";

type Failure = { error: string };

/** One name's saved decision, by the ref its row has on the page. */
export interface DecidedIdentity {
  ref: string;
  decision: PreflightDecision;
}

export interface GroupApproval {
  group: EvidenceGroup;
  approvedBy: string;
  /** Every decided member of the group in this scope, including those decided before. */
  decided: DecidedIdentity[];
}

function failure(error: string, status = 400): OperationResult<Failure> {
  return operationResult({ error }, { status });
}

/** The GHES target and organization a request names, or null when either is not configured. */
function ghesScope(input: Record<string, unknown>) {
  const target = getMigrationTargetProfile(String(input.targetProfileId ?? ""));
  const organization = String(input.targetOrg ?? "");
  if (target?.platform !== "ghes" || !target.organizations.includes(organization)) return null;
  return { target, organization };
}

function decided(mapping: IdentityMapping): DecidedIdentity | null {
  if (mapping.status !== "approved" || mapping.targetLogin === null) return null;
  return {
    ref: sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity),
    decision: {
      decision: mapping.decision,
      target: mapping.targetLogin,
      approvedBy: mapping.approvedBy,
    },
  };
}

export function approveIdentityGroup(
  locals: App.Locals,
  input: Record<string, unknown>,
): OperationResult<GroupApproval | Failure> {
  const scope = ghesScope(input);
  if (!scope) return failure("Choose a configured GHES target and organization.");
  const { group } = input;
  // Needs review proposes nothing, so there is nothing a group approval could apply.
  if (!isEvidenceGroup(group) || evidenceGroupRule(group).proposal === null)
    return failure("Choose a group that proposes a decision.");
  const { target, organization } = scope;
  // Only the same-directory group depends on the statement; storage checks the
  // revision the review saw in the transaction that records the approval.
  const seen = input.sameDirectoryRevision;
  const approval = approveEvidenceGroup(
    target.apiUrl,
    organization,
    group,
    approverName(locals),
    typeof seen === "number" ? seen : undefined,
  );
  if (!approval) {
    const host = new URL(target.webUrl).host;
    return failure(`Same directory changed for ${host}. Check the names again.`, 409);
  }
  const { approvedBy, applied } = approval;
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_group_approved",
    resourceType: "migration_identity",
    resourceId: group,
    // A team approval belongs to one organization; a user group covers the instance.
    metadata: {
      targetProfileId: target.id,
      ...(group === "teams" ? { organization } : {}),
      group,
      applied,
    },
  });
  return operationResult({
    group,
    approvedBy,
    decided: listIdentityMappings(target.apiUrl, organization)
      .filter((mapping) => mapping.evidenceGroup === group)
      .flatMap((mapping) => decided(mapping) ?? []),
  });
}

interface DecisionRequest {
  sourceKind: Parameters<typeof validateIdentityInput>[0];
  sourceRef: string;
  targetLogin: string;
  decision: GhesDecision;
  /** The saved decision the page showed, when this overrides one. */
  previous: { login: string; decision: GhesDecision } | null;
}

function decisionRequest(input: Record<string, unknown>): DecisionRequest | null {
  const { sourceKind, sourceRef, targetLogin, decision, previous } = input;
  if (typeof sourceKind !== "string" || !isIdentitySourceKind(sourceKind)) return null;
  if (!sourceKind.startsWith("ghe-migrator:") || !isGhesDecision(decision)) return null;
  if (typeof sourceRef !== "string" || typeof targetLogin !== "string") return null;
  if (previous === undefined || previous === null)
    return { sourceKind, sourceRef, targetLogin, decision, previous: null };
  if (typeof previous !== "object") return null;
  const { login, decision: previousDecision } = previous as Record<string, unknown>;
  if (typeof login !== "string" || !isGhesDecision(previousDecision)) return null;
  return {
    sourceKind,
    sourceRef,
    targetLogin,
    decision,
    previous: { login, decision: previousDecision },
  };
}

/** Saves a first decision, or edits the one the page showed; throws the reason either is refused. */
function saveDecision(
  scope: NonNullable<ReturnType<typeof ghesScope>>,
  request: DecisionRequest,
  sourceIdentity: string,
  approvedBy: string,
): void {
  const { target, organization } = scope;
  const mapping = validateIdentityInput(request.sourceKind, {
    sourceIdentity,
    targetLogin: request.targetLogin,
    decision: request.decision,
  });
  if (!request.previous) {
    saveIdentityMappings(target.apiUrl, organization, request.sourceKind, [mapping], approvedBy);
    return;
  }
  const edited = editIdentityMapping(
    target.apiUrl,
    organization,
    request.sourceKind,
    mapping,
    request.previous,
    approvedBy,
  );
  if (!edited) throw new Error("The decision changed or was removed. Check the names again.");
}

export function decideIdentity(
  locals: App.Locals,
  input: Record<string, unknown>,
): OperationResult<DecidedIdentity | Failure> {
  const scope = ghesScope(input);
  const request = decisionRequest(input);
  if (!scope || !request) return failure("Choose a listed name and a decision.");
  const { target, organization } = scope;
  // The page posts the row's opaque ref; the exact source key is resolved here and never returned.
  const stored = findIdentityMappingByRef(
    target.apiUrl,
    organization,
    request.sourceKind,
    request.sourceRef,
  );
  if (!stored) return failure("The name is no longer listed. Check the names again.", 409);
  const approvedBy = approverName(locals);
  try {
    saveDecision(scope, request, stored.sourceIdentity, approvedBy);
  } catch (error) {
    return failure(error instanceof Error ? error.message : "Could not save the decision.");
  }
  recordOperatorAuditEvent(locals, {
    action: request.previous
      ? "migration.identity_mapping_edited"
      : "migration.identity_mappings_saved",
    resourceType: "migration_identity",
    resourceId: sourceIdentityAuditId(request.sourceKind, stored.sourceIdentity),
    metadata: {
      targetProfileId: target.id,
      organization,
      sourceKind: request.sourceKind,
      targetLogin: request.targetLogin,
      decision: request.decision,
    },
  });
  return operationResult({
    ref: request.sourceRef,
    decision: { decision: request.decision, target: request.targetLogin, approvedBy },
  });
}

/**
 * The Mappings form that records whether the source and one GHES instance
 * share a directory, and who said so. It only changes which group a later
 * preflight proposes; the group still waits for its own approval.
 */
export function saveSameDirectory(data: FormData, locals: App.Locals) {
  const target = getMigrationTargetProfile(String(data.get("target") ?? ""));
  const choice = data.get("sameDirectory");
  if (target?.platform !== "ghes" || (choice !== "on" && choice !== "off"))
    return fail(400, { error: "Choose a configured GHES target." });
  const enabled = choice === "on";
  setSameDirectory(target.apiUrl, enabled, approverName(locals));
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_same_directory_set",
    resourceType: "migration_identity",
    resourceId: target.id,
    metadata: { targetProfileId: target.id, enabled },
  });
  const host = new URL(target.webUrl).host;
  return {
    success: enabled
      ? `Same directory is on for ${host}. Approve the group in review before it maps anyone.`
      : `Same directory is off for ${host}. Its pending names need review again.`,
  };
}
