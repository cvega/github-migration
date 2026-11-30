/**
 * Which of the names a set of repositories brings already exist on a GHES
 * target, and the evidence group each belongs to. Only reads: source evidence
 * is compared with the GHES user export, GitHub's reserved logins and the
 * organization's teams. A proposal is offered only when it could be saved as
 * it stands; anything else is left for a person to decide.
 *
 * Reading is separate from grouping. Reading asks the source and takes time;
 * grouping is immediate, so its caller can read the same-directory statement
 * and record the groups as one step.
 */
import { isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import {
  classifyUserConflict,
  type EvidenceGroup,
  evidenceGroupRule,
  ghesTeamSlug,
  type UserConflictFacts,
  userEvidenceLines,
} from "$lib/migrate/ghes-evidence";
import type { GhesUser } from "$lib/server/migrate/ghes/user-export";
import { validateIdentityInput } from "$lib/server/migrate/identity-input";
import { isStorableSourceIdentity } from "$lib/server/migrate/source-identity";
import type {
  SourceGroup,
  SourceIdentities,
  SourceIdentityCollector,
  SourceUser,
} from "$lib/source/identity-evidence";
import { ghesSuggestion } from "./catalog";
import type { GhesDirectory } from "./ghes-directory";

export interface FoundConflict {
  kind: "user" | "team";
  sourceKind: "ghe-migrator:gitlab" | "ghe-migrator:bitbucket-server" | `${string}:team`;
  /** The exact source URL the archive reports: the key a decision is saved under. */
  sourceIdentity: string;
  /** The repositories that bring this name. */
  repositories: string[];
  /** The GHES login or team slug that already exists; null for a reserved login nobody holds. */
  existing: string | null;
  group: EvidenceGroup;
  proposedLogin: string | null;
  suggestedSeparate: string | null;
  reservedLogin: boolean;
  evidence: string[];
}

export interface ConflictInputs {
  /** `ghe-migrator:gitlab` or `ghe-migrator:bitbucket-server`, the kind a user decision is saved under. */
  userKind: "ghe-migrator:gitlab" | "ghe-migrator:bitbucket-server";
  names: { edition: string; family: string; host: string };
  /** The identities each repository brings, by repository. */
  identities: ReadonlyMap<string, SourceIdentities>;
  directory: GhesDirectory;
  collector: SourceIdentityCollector;
  signal: AbortSignal;
}

/** A source user whose login exists on GHES or is reserved, with all the evidence the source gives. */
export interface ConflictingUser {
  user: SourceUser;
  /** The repositories that bring this user. */
  repositories: string[];
}

/** Evidence for this many users is read at once, so a large batch stays bounded. */
const COMPLETION_CONCURRENCY = 4;

/** Whether this decision could be saved exactly as proposed. */
function canSave(kind: string, sourceIdentity: string, targetLogin: string, separate: boolean) {
  try {
    validateIdentityInput(kind as Parameters<typeof validateIdentityInput>[0], {
      sourceIdentity,
      targetLogin,
      decision: separate ? "separate" : "map",
    });
    return true;
  } catch {
    return false;
  }
}

/** Each name once, with every repository that brings it. An unstorable key is left out. */
function byKey<T extends { key: string }>(
  identities: ReadonlyMap<string, SourceIdentities>,
  kind: string,
  pick: (found: SourceIdentities) => T[],
  conflicts: (identity: T) => boolean,
): { identity: T; repositories: string[] }[] {
  const found = new Map<string, { identity: T; repositories: string[] }>();
  for (const [repository, listed] of identities) {
    for (const identity of pick(listed)) {
      if (!conflicts(identity) || !isStorableSourceIdentity(kind, identity.key)) continue;
      const entry = found.get(identity.key) ?? { identity, repositories: [] };
      if (!entry.repositories.includes(repository)) entry.repositories.push(repository);
      found.set(identity.key, entry);
    }
  }
  return [...found.values()];
}

/** The `<login>-<source>` login to keep a user separate, when it is free and could be saved. */
function freeSeparateLogin(
  inputs: ConflictInputs,
  user: SourceUser,
  logins: ReadonlyMap<string, GhesUser>,
): { suggested: string | null; free: boolean } {
  const { suggestedSeparate } = ghesSuggestion({
    sourceKind: inputs.userKind,
    sourceIdentity: user.key,
  });
  const free =
    suggestedSeparate !== null &&
    !logins.has(suggestedSeparate.toLowerCase()) &&
    canSave(inputs.userKind, user.key, suggestedSeparate, true);
  return { suggested: suggestedSeparate, free };
}

function ghesLogins(directory: GhesDirectory): Map<string, GhesUser> {
  return new Map(directory.users.map((user) => [user.login.toLowerCase(), user]));
}

function userConflict(
  inputs: ConflictInputs,
  { user, repositories }: ConflictingUser,
  logins: ReadonlyMap<string, GhesUser>,
  sameDirectory: boolean,
): FoundConflict {
  const existing = logins.get(user.login.toLowerCase()) ?? null;
  const separate = freeSeparateLogin(inputs, user, logins);
  const facts: UserConflictFacts = {
    source: user,
    targetEmail: existing?.email ?? null,
    reservedLogin: isReservedGhesLogin(user.login),
    sameDirectory,
    canProposeSeparate: separate.free,
  };
  const group = classifyUserConflict(facts);
  const proposal = evidenceGroupRule(group).proposal;
  const mapTarget =
    existing && canSave(inputs.userKind, user.key, existing.login, false) ? existing.login : null;
  return {
    kind: "user",
    sourceKind: inputs.userKind,
    sourceIdentity: user.key,
    repositories,
    existing: existing?.login ?? null,
    // A map that could not be saved is reviewed like any other missing proposal.
    group: proposal === "map" && mapTarget === null ? "needs-review" : group,
    proposedLogin: proposal === "separate" ? separate.suggested : proposal ? mapTarget : null,
    suggestedSeparate: separate.suggested,
    reservedLogin: facts.reservedLogin,
    evidence: userEvidenceLines(facts, inputs.names),
  };
}

/**
 * The source users whose login exists on GHES or is reserved, each with the
 * evidence its listing left out. This is the slow part of a check: it groups
 * nothing, so nothing here depends on the same-directory statement.
 */
export async function readConflictingUsers(inputs: ConflictInputs): Promise<ConflictingUser[]> {
  const logins = ghesLogins(inputs.directory);
  const candidates = byKey(
    inputs.identities,
    inputs.userKind,
    (found) => found.users,
    (user) => logins.has(user.login.toLowerCase()) || isReservedGhesLogin(user.login),
  );
  const users: ConflictingUser[] = [];
  for (let start = 0; start < candidates.length; start += COMPLETION_CONCURRENCY) {
    const batch = candidates.slice(start, start + COMPLETION_CONCURRENCY);
    const completed = await Promise.all(
      batch.map(({ identity }) => inputs.collector.complete(identity, inputs.signal)),
    );
    inputs.signal.throwIfAborted();
    batch.forEach(({ repositories }, index) => {
      const user = completed[index];
      if (user) users.push({ user, repositories });
    });
  }
  return users;
}

function teamConflicts(inputs: ConflictInputs): FoundConflict[] {
  const teams = new Set(inputs.directory.teams);
  const sourceKind = `${inputs.userKind}:team` as const;
  return byKey(
    inputs.identities,
    sourceKind,
    (found) => found.groups,
    (group: SourceGroup) => teams.has(ghesTeamSlug(group.name)),
  ).map(({ identity, repositories }) => {
    const slug = ghesTeamSlug(identity.name);
    return {
      kind: "team",
      sourceKind,
      sourceIdentity: identity.key,
      repositories,
      existing: slug,
      group: "teams",
      proposedLogin: canSave(sourceKind, identity.key, slug, false) ? slug : null,
      suggestedSeparate: null,
      reservedLogin: false,
      evidence: [],
    };
  });
}

/**
 * Every name the repositories bring that already exists on the target, users
 * first, each in its evidence group. `sameDirectory` is the statement in force
 * at the moment of grouping: the caller reads it together with the write that
 * records these groups, never before the source was read.
 */
export function groupConflicts(
  inputs: ConflictInputs,
  users: ConflictingUser[],
  sameDirectory: boolean,
): FoundConflict[] {
  const logins = ghesLogins(inputs.directory);
  return [
    ...users.map((user) => userConflict(inputs, user, logins, sameDirectory)),
    ...teamConflicts(inputs),
  ];
}
