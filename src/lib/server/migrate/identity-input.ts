import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { MAX_CSV_ROWS } from "$lib/migrate/csv-limits";
import {
  canKeepSeparate,
  exportedTeamSlug,
  type GhesDecision,
  isReservedGhesLogin,
} from "$lib/migrate/ghes-decisions";
import { mappingKey, mappingParts, mappingSource } from "$lib/source/mapping-key";
import { MAX_SOURCE_IDENTITY_LENGTH } from "./source-identity";

/**
 * Whether entered text can become part of an exact key as typed. Keys are
 * never trimmed or cleaned, so text with whitespace at the edges is refused.
 */
function isPadded(value: string): boolean {
  return value !== value.trim();
}

const PADDED = "has whitespace at the start or end; enter it exactly";

/**
 * Refuses text with an unpaired UTF-16 surrogate. Such text cannot be stored or
 * sent exactly: SQLite, URL encoding and the map CSV would each rewrite it as
 * U+FFFD, so it would never match the identity it names. Only the field is named.
 */
function requireWellFormed(field: string, ...values: string[]): void {
  if (!values.every((value) => value.isWellFormed()))
    throw new Error(`The ${field} is not well-formed Unicode text; enter it exactly.`);
}

const IDENTITY_SOURCE_KINDS = [
  "ghe-migrator:bitbucket-server",
  "ghe-migrator:gitlab",
  "ghe-migrator:bitbucket-server:team",
  "ghe-migrator:gitlab:team",
  "mannequin-login",
  "mannequin-id",
] as const;

export type IdentitySourceKind = (typeof IDENTITY_SOURCE_KINDS)[number];
export interface IdentityInput {
  sourceIdentity: string;
  targetLogin: string;
  /** Absent means `map`, the only decision a mannequin can carry. */
  decision?: GhesDecision;
}

export function isIdentitySourceKind(value: string): value is IdentitySourceKind {
  return IDENTITY_SOURCE_KINDS.some((kind) => kind === value);
}

/** Refuses a source key of this kind that could not be stored and matched exactly as entered. */
function validateSourceIdentity(kind: IdentitySourceKind, sourceIdentity: string): void {
  requireWellFormed("source identity", sourceIdentity);
  if (
    !sourceIdentity ||
    sourceIdentity.length > MAX_SOURCE_IDENTITY_LENGTH ||
    /\p{Cc}/u.test(sourceIdentity)
  ) {
    throw new Error("Source identity is empty, too long, or contains control characters.");
  }
  if (isPadded(sourceIdentity)) throw new Error(`The source identity ${PADDED}.`);
  if (kind.startsWith("ghe-migrator:")) {
    if (!mappingParts(sourceIdentity)) throw new Error("Choose a configured source and name.");
  } else if (kind === "mannequin-id" && !/^[a-zA-Z0-9_=-]{1,200}$/.test(sourceIdentity)) {
    throw new Error("Enter a valid mannequin node ID.");
  } else if (
    kind === "mannequin-login" &&
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/.test(sourceIdentity)
  ) {
    throw new Error("Enter an exact mannequin login.");
  }
}

export function validateIdentityInput(
  kind: IdentitySourceKind,
  input: IdentityInput,
): IdentityInput {
  // Both values are stored and compared exactly as entered, so neither is trimmed.
  const { sourceIdentity, targetLogin } = input;
  validateSourceIdentity(kind, sourceIdentity);
  requireWellFormed("target", targetLogin);
  if (isPadded(targetLogin)) throw new Error(`The target ${PADDED}.`);
  validateTarget(kind, targetLogin, input.decision ?? "map");
  if (input.decision === "create") {
    const parts = mappingParts(sourceIdentity);
    if (!parts || targetLogin !== exportedTeamSlug(parts.name, kind, parts.api))
      throw new Error("Create the team under its exported name.");
  }
  return input.decision
    ? { sourceIdentity, targetLogin, decision: input.decision }
    : { sourceIdentity, targetLogin };
}

/** GitHub.com appends the enterprise shortcode to a provisioned managed username. */
export function isReclaimLogin(login: string): boolean {
  return login.length <= 39 && /^[a-z0-9][a-z0-9-]*(?:_[a-z0-9]{3,8})?$/i.test(login);
}

/**
 * The target login or team slug for this decision. Only a GHES user can be
 * kept separate: ghe-migrator's documented team actions are `import` and
 * `merge`, so no supported mapping creates a conflicting team under a new slug.
 * A kept-separate login cannot be one GitHub reserves, because GHES would
 * refuse to create it.
 */
function validateTarget(kind: IdentitySourceKind, targetLogin: string, decision: GhesDecision) {
  if (decision === "create" && !kind.endsWith(":team"))
    throw new Error("Only GHES teams can be created.");
  if (decision === "separate" && !canKeepSeparate(kind))
    throw new Error(
      kind.endsWith(":team")
        ? "Choose merge or create for a GHES team."
        : "Only GHES users can be kept separate.",
    );
  if (kind.endsWith(":team")) {
    if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(targetLogin))
      throw new Error("Enter the exact target GitHub team slug.");
  } else if (
    !(kind.startsWith("mannequin-")
      ? isReclaimLogin(targetLogin)
      : /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(targetLogin))
  ) {
    throw new Error(
      decision === "separate"
        ? "Enter a valid new GitHub login."
        : "Enter a valid target GitHub username.",
    );
  } else if (decision === "separate" && isReservedGhesLogin(targetLogin)) {
    throw new Error(`${targetLogin} is reserved on GitHub. Choose another login to keep separate.`);
  }
}

/** The decision words a Mappings CSV uses, as the interface says them; `rename` is ghe-migrator's term. */
const CSV_DECISIONS: Record<string, GhesDecision> = {
  map: "map",
  keep_separate: "separate",
  create: "create",
};
const CSV_DECISION_WORDS: Record<GhesDecision, string> = {
  map: "map",
  separate: "keep_separate",
  create: "create",
};
export interface ParsedIdentityCsv {
  mappings: IdentityInput[];
  /** Rows exported as pending and still left without a target or decision. */
  undecided: number;
}

function csvHeader(kind: IdentitySourceKind) {
  if (kind.endsWith(":team"))
    return ["source", "source_group", "organization", "ghes_team", "decision"];
  if (canKeepSeparate(kind)) return ["source", "source_username", "ghes_username", "decision"];
  return ["source_identity", "target_username"];
}

function csvDecision(word: string): GhesDecision {
  if (word === "") return "map";
  const decision = Object.hasOwn(CSV_DECISIONS, word) ? CSV_DECISIONS[word] : undefined;
  if (!decision) throw new Error("Enter map or keep_separate as the decision.");
  return decision;
}

function csvTeamDecision(word: string | undefined): GhesDecision {
  if (word === "map" || word === "create") return word;
  throw new Error("Enter map or create as the team decision.");
}

function csvRow(kind: IdentitySourceKind, row: string[], api: string, organization: string) {
  const ghes = kind.startsWith("ghe-migrator:");
  const team = kind.endsWith(":team");
  const targetLogin = row[ghes ? (team ? 3 : 2) : 1] ?? "";
  if (ghes && !targetLogin) return null;
  if (ghes && (row[0] !== mappingSource(kind, api) || (team && row[2] !== organization)))
    throw new Error("Choose the source and destination organization named in the CSV.");
  const name = (row[1] ?? "").replace(/^'(?=['=+@-])/, "");
  const sourceIdentity = ghes ? mappingKey(api, name) : (row[0] ?? "");
  return validateIdentityInput(kind, {
    sourceIdentity,
    targetLogin,
    ...(team
      ? { decision: csvTeamDecision(row[4]) }
      : canKeepSeparate(kind)
        ? { decision: csvDecision(row[3] ?? "") }
        : {}),
  });
}

/** Every row of a CSV, or the message naming why it is malformed. Fields are kept exactly. */
function csvRecords(csv: string, targetHeader: string): string[][] {
  // csv-parse silently rewrites an unpaired surrogate as U+FFFD, so the whole
  // text is checked first; an uploaded file is strictly decoded and never has one.
  if (!csv.isWellFormed())
    throw new Error("The CSV text is not well-formed Unicode. Nothing was saved.");
  try {
    // A padded value is refused by row, never trimmed.
    return parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: false });
  } catch {
    throw new Error(`The CSV is malformed. Use ${targetHeader} as the header.`);
  }
}

/**
 * The decisions in a Mappings CSV, all or none: any invalid row refuses the
 * file, naming its row number. Rows with a blank GHES target stay undecided.
 */
export function parseIdentityCsv(
  kind: IdentitySourceKind,
  csv: string,
  api = "",
  organization = "",
): ParsedIdentityCsv {
  const targetHeader = csvHeader(kind).join(",");
  const rows = csvRecords(csv, targetHeader);
  const expected = csvHeader(kind);
  if (!kind.startsWith("ghe-migrator:") && rows[0]?.[2] === "source_origin") {
    expected.push("source_origin");
    if (!api || rows.slice(1).some((row) => row[2] !== api))
      throw new Error("Choose the source named in the CSV.");
  }
  if (!kind.startsWith("ghe-migrator:") && rows[0]?.[2] === "source") expected.push("source");
  const columns =
    rows[0]?.length === expected.length && expected.every((field, i) => rows[0]?.[i] === field);
  if (!columns || rows.length < 2)
    throw new Error(`The CSV must have ${targetHeader} headers and at least one mapping.`);
  if (rows.length > MAX_CSV_ROWS + 1)
    throw new Error(`The CSV cannot contain more than ${MAX_CSV_ROWS} mappings.`);
  const seen = new Set<string>();
  const parsed: ParsedIdentityCsv = { mappings: [], undecided: 0 };
  rows.slice(1).forEach((row, index) => {
    const fail = (message: string) => new Error(`CSV row ${index + 2}: ${message}`);
    let parsedRow: ReturnType<typeof csvRow>;
    try {
      parsedRow = csvRow(kind, row, api, organization);
    } catch (error) {
      throw fail(error instanceof Error ? error.message : "Invalid mapping.");
    }
    if (!parsedRow) {
      parsed.undecided++;
      return;
    }
    const input = parsedRow;
    const { sourceIdentity } = input;
    const key = kind === "mannequin-login" ? sourceIdentity.toLowerCase() : sourceIdentity;
    if (seen.has(key)) throw fail("duplicate source identity.");
    seen.add(key);
    parsed.mappings.push(input);
  });

  return parsed;
}

export interface IdentityCsvRow {
  sourceIdentity: string;
  /** Null for a pending GHES identity that has no decision yet. */
  targetLogin: string | null;
  decision: GhesDecision;
}

export function writeIdentityCsv(
  kind: IdentitySourceKind,
  rows: IdentityCsvRow[],
  organization = "",
  origin = "",
) {
  const records = rows.map((row) => {
    if (!kind.startsWith("ghe-migrator:"))
      return [row.sourceIdentity, row.targetLogin, ...(origin ? [origin] : [])];
    const parts = mappingParts(row.sourceIdentity);
    if (!parts) throw new Error("Invalid stored mapping identity.");
    return [
      mappingSource(kind, parts.api),
      /^['=+@-]/.test(parts.name) ? `'${parts.name}` : parts.name,
      ...(kind.endsWith(":team")
        ? [organization, row.targetLogin, row.targetLogin ? row.decision : ""]
        : [row.targetLogin, row.targetLogin ? CSV_DECISION_WORDS[row.decision] : ""]),
    ];
  });
  return stringify([[...csvHeader(kind), ...(origin ? ["source_origin"] : [])], ...records]);
}
