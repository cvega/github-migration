import type { GhesDecision } from "$lib/migrate/ghes-decisions";
import { isIdentitySourceKind } from "../identity-input";
import { saveIdentityMappings } from "./identity-mappings";

/**
 * Test fixture: save an approved decision through the production save path.
 * Approval itself only decides a pending row, so tests that need a decision
 * already in place, discovered or not, seed it here.
 */
export function saveApprovedMapping(mapping: {
  targetApiUrl: string;
  targetOrg: string;
  sourceKind: string;
  sourceIdentity: string;
  targetLogin: string;
  decision?: GhesDecision;
}): void {
  if (!isIdentitySourceKind(mapping.sourceKind))
    throw new TypeError(`Unknown identity kind ${mapping.sourceKind}`);
  const { sourceIdentity, targetLogin, decision } = mapping;
  saveIdentityMappings(mapping.targetApiUrl, mapping.targetOrg, mapping.sourceKind, [
    { sourceIdentity, targetLogin, ...(decision ? { decision } : {}) },
  ]);
}
