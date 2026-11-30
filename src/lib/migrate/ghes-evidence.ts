/**
 * Evidence groups for names that already exist on a GHES target, shared by the
 * preflight, Mappings and the review stage. A conflict belongs to exactly one
 * group, chosen in a fixed order from what the source and GHES report. A group
 * only proposes a decision: nothing applies until an administrator approves the
 * group, and a person with missing evidence is never proposed a map.
 */
import { reportedEmail, type SourceUserEvidence } from "$lib/source/identity-evidence";
import type { GhesDecision } from "./ghes-decisions";

export const EVIDENCE_GROUPS = [
  "service-reserved",
  "deactivated",
  "same-email",
  "same-directory",
  "needs-review",
  "teams",
] as const;
export type EvidenceGroup = (typeof EVIDENCE_GROUPS)[number];
export type UserEvidenceGroup = Exclude<EvidenceGroup, "teams">;

export function isEvidenceGroup(value: unknown): value is EvidenceGroup {
  return EVIDENCE_GROUPS.some((group) => group === value);
}

interface EvidenceGroupRule {
  label: string;
  /** The decision the group proposes for its members; null when each is decided alone. */
  proposal: GhesDecision | null;
  /** The proposal in interface words. A team is merged, never mapped or renamed. */
  proposalLabel: string;
}

const GROUP_RULES: Record<EvidenceGroup, EvidenceGroupRule> = {
  "service-reserved": {
    label: "Service and reserved accounts",
    proposal: "separate",
    proposalLabel: "Keep separate",
  },
  deactivated: {
    label: "Deactivated in the source",
    proposal: "separate",
    proposalLabel: "Keep separate",
  },
  "same-email": { label: "Same login and same email", proposal: "map", proposalLabel: "Map" },
  "same-directory": { label: "Same directory", proposal: "map", proposalLabel: "Map" },
  "needs-review": { label: "Needs review", proposal: null, proposalLabel: "None: decide each" },
  teams: { label: "Teams in the organization", proposal: "map", proposalLabel: "Merge" },
};

export function evidenceGroupRule(group: EvidenceGroup): EvidenceGroupRule {
  return GROUP_RULES[group];
}

export interface UserConflictFacts {
  source: SourceUserEvidence;
  /** The email GHES reports for the account with the same login. */
  targetEmail: string | null;
  /** GitHub reserves the source login, so GHES never lets an import create it. */
  reservedLogin: boolean;
  /** An administrator said the source and this GHES instance share one directory. */
  sameDirectory: boolean;
  /** A free login to keep this person separate can be suggested. */
  canProposeSeparate: boolean;
}

/** Emails compare without letter case; nothing else is normalized, so space around one counts. */
function sameEmail(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * The one group a user conflict belongs to, in the order the spec fixes. Keep
 * separate needs a login to propose, so an account without one is reviewed. A
 * map is proposed only for a known person on a known active account whose
 * email both sides report: any missing field sends the person to review. An
 * email with nothing to read in it is a missing one, on either side.
 */
export function classifyUserConflict(facts: UserConflictFacts): UserEvidenceGroup {
  const { source } = facts;
  if (facts.reservedLogin || source.bot === true)
    return facts.canProposeSeparate ? "service-reserved" : "needs-review";
  if (source.state?.active === false)
    return facts.canProposeSeparate ? "deactivated" : "needs-review";
  if (source.bot !== false || source.state?.active !== true) return "needs-review";
  // Same directory is a statement about the instance, not evidence about one
  // account. A group approval covers later batches, so a person either side
  // reports no email for must never enter a group that maps. Both emails are
  // read here, whatever the caller normalized: two blank values are not one
  // address, and a blank beside a real one is not a differing address.
  const sourceEmail = reportedEmail(source.email);
  const targetEmail = reportedEmail(facts.targetEmail);
  if (sourceEmail === null || targetEmail === null) return "needs-review";
  if (sameEmail(sourceEmail, targetEmail)) return "same-email";
  return facts.sameDirectory ? "same-directory" : "needs-review";
}

interface EvidenceNames {
  /** The source edition, such as `Bitbucket Cloud`. */
  edition: string;
  /** The source family, such as `Bitbucket`. */
  family: string;
  /** The GHES host. */
  host: string;
}

/** Names the side with no email by the same rule that grouped the person. */
function emailEvidence(source: string | null, target: string | null, names: EvidenceNames) {
  const reported = reportedEmail(source);
  if (reported === null) return `No email in ${names.edition}`;
  return `${reported} against ${reportedEmail(target) ?? `no email on ${names.host}`}`;
}

function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * The evidence from both sides in the order it decided the group, as short
 * lines: what the source says the account is, then the two emails. A field the
 * source did not report is named, so a reviewer sees why nothing was proposed.
 */
export function userEvidenceLines(facts: UserConflictFacts, names: EvidenceNames): string[] {
  const { source } = facts;
  const lines: string[] = [];
  if (facts.reservedLogin) lines.push("Reserved login on GitHub");
  if (source.bot === true) lines.push(`Bot or service account in ${names.family}`);
  if (source.bot === null) lines.push(`Account type not reported by ${names.edition}`);
  if (source.state === null) lines.push(`Active state not reported by ${names.edition}`);
  else if (!source.state.active) lines.push(`${capitalized(source.state.word)} in ${names.family}`);
  lines.push(emailEvidence(source.email, facts.targetEmail, names));
  return lines;
}

/**
 * The slug GitHub gives a team name: lower case, with each run of other
 * characters replaced by one hyphen. A source group conflicts with a team when
 * its slug is already a team in the target organization.
 */
export function ghesTeamSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** One name that already exists on GHES, as the review stage shows it. */
export interface PreflightIdentity {
  /** The opaque handle forms post; the exact source key never reaches the page. */
  ref: string;
  sourceKind: string;
  kind: "user" | "team";
  sourceLabel: string;
  sourceRecognized: boolean;
  /** The GHES login or team slug that already exists, or null for a reserved login. */
  existing: string | null;
  evidence: string[];
  /** The login or slug the group's proposal would save, or null when none can be proposed. */
  proposedTarget: string | null;
  /** The `<login>-<source>` login offered for keeping a user separate. */
  suggestedSeparate: string | null;
  reservedLogin: boolean;
  decision: PreflightDecision | null;
}

export interface PreflightDecision {
  decision: GhesDecision;
  target: string;
  approvedBy: string | null;
}

export interface PreflightGroup {
  group: EvidenceGroup;
  /** Who approved the group for this GHES instance, or null while it waits. */
  approvedBy: string | null;
  identities: PreflightIdentity[];
}

/**
 * The same-directory statement as one check saw it. Approving that group posts
 * the revision back, and is refused once the statement has changed.
 */
export interface SameDirectoryStatement {
  enabled: boolean;
  revision: number;
}

/** Every name the selected repositories bring that already exists on the GHES target. */
export interface IdentityPreflight {
  targetProfileId: string;
  host: string;
  organization: string;
  /** Groups in spec order; a group without members is left out. */
  groups: PreflightGroup[];
  /** Per repository, the refs of the names it brings, decided or not. */
  repositories: { source: string; refs: string[] }[];
  /** The instance's same-directory statement this check grouped names by. */
  sameDirectory: SameDirectoryStatement;
  /** False when a source listing was cut short, so some names may be missing. */
  complete: boolean;
}

/**
 * Whether a review may offer to approve this group: it proposes a decision,
 * and the same-directory group only while its statement is on. With it off the
 * group lists only people decided earlier, and nothing is left to approve.
 */
export function isApprovableGroup(preflight: IdentityPreflight, group: EvidenceGroup): boolean {
  if (evidenceGroupRule(group).proposal === null) return false;
  return group !== "same-directory" || preflight.sameDirectory.enabled;
}

function isDecided(identity: PreflightIdentity): boolean {
  return identity.decision !== null;
}

/** The refs of the names that still have no decision. */
export function undecidedRefs(preflight: IdentityPreflight): Set<string> {
  return new Set(
    preflight.groups.flatMap((group) =>
      group.identities.filter((identity) => !isDecided(identity)).map((identity) => identity.ref),
    ),
  );
}

export interface PreflightReadiness {
  /** Repositories whose names are all decided, in their listed order. */
  ready: string[];
  waiting: string[];
  /** Distinct undecided names among the waiting repositories. */
  undecided: number;
}

/** Which repositories may launch: those whose names are all decided. The rest wait. */
export function preflightReadiness(preflight: IdentityPreflight): PreflightReadiness {
  const pending = undecidedRefs(preflight);
  const ready: string[] = [];
  const waiting: string[] = [];
  for (const repository of preflight.repositories)
    (repository.refs.some((ref) => pending.has(ref)) ? waiting : ready).push(repository.source);
  return { ready, waiting, undecided: pending.size };
}
