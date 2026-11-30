/**
 * The GHES name preflight: before anything is exported, find the users and
 * groups the selected repositories bring that already exist on the GHES
 * target, put each in its evidence group, and record it as pending. A group
 * an administrator already approved decides its new members; nothing else is
 * decided here. Only names and evidence the administrator page may show leave
 * the server, and each row is named by an opaque ref, never its source key.
 */
import { canKeepSeparate } from "$lib/migrate/ghes-decisions";
import {
  EVIDENCE_GROUPS,
  type EvidenceGroup,
  type IdentityPreflight,
  type PreflightGroup,
  type PreflightIdentity,
  type SameDirectoryStatement,
  undecidedRefs,
} from "$lib/migrate/ghes-evidence";
import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { validateAuthAvailable } from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { getMigrationTargetProfile } from "$lib/server/core/targets";
import {
  applyGroupProposals,
  listGroupApprovals,
  recordPreflightIdentity,
  underSameDirectory,
} from "$lib/server/migrate/database/identity-groups";
import {
  type IdentityMapping,
  listIdentityMappings,
} from "$lib/server/migrate/database/identity-mappings";
import { GhesUserExportError } from "$lib/server/migrate/ghes/user-export";
import { resolveEffectiveSourceApiUrl } from "$lib/server/migrate/ports/source-runtime";
import { batchMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { sourceIdentityDisplay, sourceIdentityRef } from "$lib/server/migrate/source-identity";
import type { SourceIdentities, SourceIdentityCollector } from "$lib/source/identity-evidence";
import {
  getSourceProviderAdapter,
  matchSourceEdition,
  type SourceProvider,
} from "$lib/source-provider";
import { type OperationResult, operationResult } from "../operation-result";
import { type GhesDirectory, readGhesDirectory } from "./ghes-directory";
import {
  type ConflictInputs,
  type FoundConflict,
  groupConflicts,
  readConflictingUsers,
} from "./preflight-conflicts";

/** The whole check, both sides, before the review stage gives up on it. */
const PREFLIGHT_DEADLINE_MS = 120_000;
/** Repositories whose source identities are listed at once. */
const LISTING_CONCURRENCY = 4;

const defaults = {
  collector: (provider: SourceProvider): SourceIdentityCollector | null =>
    getServerSourceProviderAdapter(provider).identityCollector?.() ?? null,
  readDirectory: readGhesDirectory,
};
let dependencies = { ...defaults };

/** Replaces the remote readers with in-process fakes; returns the function that restores them. */
export function __setIdentityPreflightDependenciesForTests(
  overrides: Partial<typeof defaults>,
): () => void {
  dependencies = { ...defaults, ...overrides };
  return () => {
    dependencies = { ...defaults };
  };
}

type PreflightError = { error: string };

interface PreflightScope {
  target: NonNullable<ReturnType<typeof getMigrationTargetProfile>>;
  organization: string;
  repositories: string[];
  userKind: ConflictInputs["userKind"];
  names: ConflictInputs["names"];
  collector: SourceIdentityCollector;
}

/** The kinds a GHES user decision is saved under; only sources with a GHES route have one. */
function isGhesUserKind(kind: string): kind is ConflictInputs["userKind"] {
  return canKeepSeparate(kind);
}

function refusal(error: string, status = 400): OperationResult<PreflightError> {
  return operationResult({ error }, { status });
}

/**
 * What a preflight may reach: exactly what launching the same repositories
 * would. The request passes the batch rules and migration admission first, so
 * server credentials read only their configured source and its admitted scope.
 */
function preflightScope(input: Record<string, unknown>): PreflightScope | PreflightError {
  const validated = validateBody(batchMigrationSchema, input);
  if (!validated.ok) return { error: validated.error };
  const body = validated.value;
  const target = getMigrationTargetProfile(body.targetProfileId);
  if (target?.platform !== "ghes" || !target.organizations.includes(body.targetOrg))
    return { error: "Choose a configured GHES target and organization." };
  const provider = body.sourceProvider;
  const admission = validateAuthAvailable(body);
  if (!provider || admission) return { error: admission ?? "Choose a source platform." };
  const edition = matchSourceEdition(provider, resolveEffectiveSourceApiUrl(body));
  const collector = dependencies.collector(provider);
  const userKind = `ghe-migrator:${provider}`;
  if (!edition?.identityEvidence || !collector || !isGhesUserKind(userKind))
    return { error: "This source has no GHES name check." };
  if (!body.repos) return { error: "repos must contain at least one org/repo entry" };
  return {
    target,
    organization: body.targetOrg,
    repositories: [...new Set(body.repos)],
    userKind,
    names: {
      edition: edition.identityEvidence.name,
      family: getSourceProviderAdapter(provider).presentation.shortName,
      host: new URL(target.webUrl).host,
    },
    collector,
  };
}

async function listSourceIdentities(
  scope: PreflightScope,
  signal: AbortSignal,
): Promise<Map<string, SourceIdentities>> {
  const identities = new Map<string, SourceIdentities>();
  const { repositories } = scope;
  for (let start = 0; start < repositories.length; start += LISTING_CONCURRENCY) {
    const batch = repositories.slice(start, start + LISTING_CONCURRENCY);
    const listed = await Promise.all(batch.map((path) => scope.collector.list(path, signal)));
    signal.throwIfAborted();
    batch.forEach((path, index) => {
      const found = listed[index];
      if (found) identities.set(path, found);
    });
  }
  return identities;
}

/** Records each conflict as pending in its group, then lets approved groups decide their members. */
function recordConflicts(scope: PreflightScope, conflicts: FoundConflict[]): void {
  const { apiUrl } = scope.target;
  for (const conflict of conflicts)
    recordPreflightIdentity({
      targetApiUrl: apiUrl,
      targetOrg: scope.organization,
      sourceKind: conflict.sourceKind,
      sourceIdentity: conflict.sourceIdentity,
      group: conflict.group,
      proposedLogin: conflict.proposedLogin,
    });
  // Only an approval in force applies, and it names its own approver.
  for (const group of listGroupApprovals(apiUrl, scope.organization).keys())
    applyGroupProposals(apiUrl, scope.organization, group);
}

function refOf(conflict: FoundConflict): string {
  return sourceIdentityRef(conflict.sourceKind, conflict.sourceIdentity);
}

function preflightIdentity(conflict: FoundConflict, stored: IdentityMapping | undefined) {
  const display = sourceIdentityDisplay(conflict.sourceKind, conflict.sourceIdentity);
  const identity: PreflightIdentity = {
    ref: refOf(conflict),
    sourceKind: conflict.sourceKind,
    kind: conflict.kind,
    sourceLabel: display.label,
    sourceRecognized: display.recognized,
    existing: conflict.existing,
    evidence: conflict.evidence,
    proposedTarget: conflict.proposedLogin,
    suggestedSeparate: conflict.suggestedSeparate,
    reservedLogin: conflict.reservedLogin,
    decision:
      stored?.status === "approved" && stored.targetLogin !== null
        ? { decision: stored.decision, target: stored.targetLogin, approvedBy: stored.approvedBy }
        : null,
  };
  // A decided name stays in the group it was decided from, whatever today's evidence says.
  return { identity, group: stored?.evidenceGroup ?? conflict.group };
}

function groupedIdentities(scope: PreflightScope, conflicts: FoundConflict[]): PreflightGroup[] {
  const { apiUrl } = scope.target;
  const stored = new Map(
    listIdentityMappings(apiUrl, scope.organization).map((mapping) => [
      sourceIdentityRef(mapping.sourceKind, mapping.sourceIdentity),
      mapping,
    ]),
  );
  const approvals = listGroupApprovals(apiUrl, scope.organization);
  const members = new Map<EvidenceGroup, PreflightIdentity[]>();
  for (const conflict of conflicts) {
    const { identity, group } = preflightIdentity(conflict, stored.get(refOf(conflict)));
    members.set(group, [...(members.get(group) ?? []), identity]);
  }
  return EVIDENCE_GROUPS.filter((group) => members.has(group)).map((group) => ({
    group,
    approvedBy: approvals.get(group) ?? null,
    identities: members.get(group) ?? [],
  }));
}

function preflightResult(
  scope: PreflightScope,
  identities: ReadonlyMap<string, SourceIdentities>,
  conflicts: FoundConflict[],
  sameDirectory: SameDirectoryStatement,
): IdentityPreflight {
  return {
    targetProfileId: scope.target.id,
    host: scope.names.host,
    organization: scope.organization,
    groups: groupedIdentities(scope, conflicts),
    repositories: scope.repositories.map((source) => ({
      source,
      refs: conflicts.filter((found) => found.repositories.includes(source)).map(refOf),
    })),
    complete: [...identities.values()].every((found) => found.complete),
    sameDirectory,
  };
}

async function checkNames(scope: PreflightScope, signal: AbortSignal): Promise<IdentityPreflight> {
  const identities = await listSourceIdentities(scope, signal);
  const directory: GhesDirectory = await dependencies.readDirectory(
    scope.target.id,
    scope.organization,
    signal,
  );
  const inputs: ConflictInputs = {
    userKind: scope.userKind,
    names: scope.names,
    identities,
    directory,
    collector: scope.collector,
    signal,
  };
  const users = await readConflictingUsers(inputs);
  // Every read is done. The statement is read only now, in the transaction
  // that records the groups, so one that changed during the check cannot group
  // a name, and the revision returned is the one these groups were made by.
  return underSameDirectory(scope.target.apiUrl, (statement) => {
    const conflicts = groupConflicts(inputs, users, statement.enabled);
    recordConflicts(scope, conflicts);
    const { enabled, revision } = statement;
    return preflightResult(scope, identities, conflicts, { enabled, revision });
  });
}

/** Why the check could not run, in words our code wrote; provider error text stays in the log. */
function failureReason(error: unknown): string {
  if (error instanceof GhesUserExportError) return error.message;
  console.error("[identity-preflight]", safeErrorReason(error, "Name check failed"));
  return "Could not compare source names with GHES.";
}

export async function runIdentityPreflight(
  locals: App.Locals,
  input: Record<string, unknown>,
): Promise<OperationResult<IdentityPreflight | PreflightError>> {
  const scope = preflightScope(input);
  if ("error" in scope) return refusal(scope.error);
  let result: IdentityPreflight;
  try {
    result = await checkNames(scope, AbortSignal.timeout(PREFLIGHT_DEADLINE_MS));
  } catch (error) {
    return refusal(failureReason(error), 502);
  }
  recordOperatorAuditEvent(locals, {
    action: "migration.identity_preflight_run",
    resourceType: "migration_identity",
    resourceId: scope.organization,
    // Counts only: a name or its evidence never reaches the audit record.
    metadata: {
      targetProfileId: scope.target.id,
      organization: scope.organization,
      repositories: scope.repositories.length,
      names: result.groups.reduce((total, group) => total + group.identities.length, 0),
      undecided: undecidedRefs(result).size,
    },
  });
  return operationResult(result);
}
