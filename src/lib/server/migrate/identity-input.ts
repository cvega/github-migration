import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { MAX_CSV_ROWS } from "$lib/migrate/csv-limits";
import {
  canKeepSeparate,
  type GhesDecision,
  isReservedGhesLogin,
} from "$lib/migrate/ghes-decisions";
import { getSourceProviderAdapter } from "$lib/source-provider";
import { ghesSourceKey, MAX_SOURCE_IDENTITY_LENGTH } from "./source-identity";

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

export function bitbucketGroupIdentity(apiUrl: string, project: string, group: string): string {
  if (!apiUrl) throw new Error("Configure the Bitbucket source before adding a group mapping.");
  requireWellFormed("Bitbucket project key or group name", project, group);
  if (!getSourceProviderAdapter("bitbucket-server").isValidNamespace(project))
    throw new Error("Enter a valid Bitbucket project key.");
  if (!group || /[\p{Cc}]/u.test(group)) throw new Error("Enter a Bitbucket group name.");
  if (isPadded(group)) throw new Error(`The Bitbucket group name ${PADDED}.`);
  return `${apiUrl.replace(/\/rest\/api\/1\.0$/, "")}/admin/groups/view?name=${encodeURIComponent(group)}#${encodeURIComponent(project)}`;
}

export function bitbucketUserIdentity(apiUrl: string, username: string): string {
  if (!apiUrl) throw new Error("Configure the Bitbucket source before adding a user mapping.");
  requireWellFormed("Bitbucket username", username);
  if (!username || /^[.]{1,2}$/.test(username) || /[/\\?#\p{Cc}]/u.test(username))
    throw new Error("Enter a Bitbucket username, not a URL.");
  if (isPadded(username)) throw new Error(`The Bitbucket username ${PADDED}.`);
  return `${apiUrl.replace(/\/rest\/api\/1\.0$/, "")}/users/${encodeURIComponent(username)}`;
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
  /** Absent means `map`, the only decision a mannequin or a CSV row can carry. */
  decision?: GhesDecision;
}

export function isIdentitySourceKind(value: string): value is IdentitySourceKind {
  return IDENTITY_SOURCE_KINDS.some((kind) => kind === value);
}

function validateGhesIdentity(sourceIdentity: string): void {
  // The exact reported URL is the key, query and fragment included; nothing is normalized.
  if (ghesSourceKey(sourceIdentity) === null)
    throw new Error(
      "GHES source identities must be exact HTTP(S) source URLs without credentials.",
    );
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
    validateGhesIdentity(sourceIdentity);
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
  return input.decision
    ? { sourceIdentity, targetLogin, decision: input.decision }
    : { sourceIdentity, targetLogin };
}

/**
 * The target login or team slug for this decision. Only a GHES user can be
 * kept separate: ghe-migrator's documented team actions are `import` and
 * `merge`, so no supported mapping creates a conflicting team under a new slug.
 * A kept-separate login cannot be one GitHub reserves, because GHES would
 * refuse to create it.
 */
function validateTarget(kind: IdentitySourceKind, targetLogin: string, decision: GhesDecision) {
  if (decision === "separate" && !canKeepSeparate(kind))
    throw new Error(
      kind.endsWith(":team")
        ? "GHES teams can only be merged into an existing team."
        : "Only GHES users can be kept separate.",
    );
  if (kind.endsWith(":team")) {
    if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(targetLogin))
      throw new Error("Enter the exact target GitHub team slug.");
  } else if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(targetLogin)) {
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
const CSV_DECISIONS: Record<string, GhesDecision> = { map: "map", keep_separate: "separate" };
const CSV_DECISION_WORDS: Record<GhesDecision, string> = { map: "map", separate: "keep_separate" };
/** An exported stand-in for a key that is not shown: the opaque ref its row already has on the page. */
const CSV_REF = /^ref:[0-9a-f]{64}$/;

export interface ParsedIdentityCsv {
  mappings: IdentityInput[];
  /** Rows exported as pending and still left without a target or decision. */
  undecided: number;
}

interface CsvColumns {
  targetHeader: string;
  /** Index of the decision column; only GHES users may carry one. */
  decision: number | null;
}

function csvTargetHeader(kind: IdentitySourceKind): string {
  return kind.endsWith(":team") ? "target_team_slug" : "target_username";
}

/**
 * The columns a Mappings CSV header names: `source_identity` and the target,
 * then optionally `decision` (GHES users only) and `source`, in that order.
 * `source` is the safe display the export writes for people; import ignores it.
 */
function csvColumns(kind: IdentitySourceKind, header: string[] | undefined): CsvColumns | null {
  const targetHeader = csvTargetHeader(kind);
  if (header?.[0] !== "source_identity" || header[1] !== targetHeader) return null;
  const optional = header.slice(2);
  const allowed = canKeepSeparate(kind) ? ["decision", "source"] : ["source"];
  let next = 0;
  for (const column of optional) {
    const index = allowed.indexOf(column, next);
    if (index < 0) return null;
    next = index + 1;
  }
  return { targetHeader, decision: optional[0] === "decision" ? 2 : null };
}

function csvDecision(word: string): GhesDecision {
  const decision = Object.hasOwn(CSV_DECISIONS, word) ? CSV_DECISIONS[word] : undefined;
  if (!decision) throw new Error("Enter map or keep_separate as the decision.");
  return decision;
}

type RefResolver = (ref: string) => string | null;

/**
 * The exact key a CSV source names. An exported `ref:` stands for a stored key
 * the export did not show, and resolves only to a row still listed in the same
 * target, organization and identity type.
 */
function csvSourceIdentity(kind: IdentitySourceKind, value: string, resolveRef: RefResolver) {
  if (!kind.startsWith("ghe-migrator:") || !CSV_REF.test(value)) return value;
  const key = resolveRef(value.slice("ref:".length));
  if (key === null) throw new Error("No listed identity matches this ref; export the CSV again.");
  return key;
}

/** One data row's exact key, and its decision to save or null for a GHES row left undecided. */
function csvRow(
  kind: IdentitySourceKind,
  row: string[],
  columns: CsvColumns,
  resolveRef: RefResolver,
): { sourceIdentity: string; input: IdentityInput | null } {
  const sourceIdentity = csvSourceIdentity(kind, row[0] ?? "", resolveRef);
  const targetLogin = row[1] ?? "";
  const word = columns.decision === null ? null : (row[columns.decision] ?? "");
  // An exported pending row keeps an empty target and decision until someone decides it.
  if (kind.startsWith("ghe-migrator:") && targetLogin === "" && !word) {
    validateSourceIdentity(kind, sourceIdentity);
    return { sourceIdentity, input: null };
  }
  const input = validateIdentityInput(kind, {
    sourceIdentity,
    targetLogin,
    ...(word === null ? {} : { decision: csvDecision(word) }),
  });
  return { sourceIdentity, input };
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
    throw new Error(`The CSV is malformed. Use source_identity,${targetHeader} as the header.`);
  }
}

/**
 * The decisions in a Mappings CSV, all or none: any invalid row refuses the
 * file, naming its row number. Keys are used exactly as written, or resolved
 * from an exported ref; a pending GHES row left empty is counted, not saved.
 */
export function parseIdentityCsv(
  kind: IdentitySourceKind,
  csv: string,
  resolveRef: RefResolver = () => null,
): ParsedIdentityCsv {
  const targetHeader = csvTargetHeader(kind);
  const rows = csvRecords(csv, targetHeader);
  const columns = csvColumns(kind, rows[0]);
  if (!columns || rows.length < 2)
    throw new Error(
      `The CSV must have source_identity,${targetHeader} headers and at least one mapping.`,
    );
  if (rows.length > MAX_CSV_ROWS + 1)
    throw new Error(`The CSV cannot contain more than ${MAX_CSV_ROWS} mappings.`);
  const seen = new Set<string>();
  const parsed: ParsedIdentityCsv = { mappings: [], undecided: 0 };
  rows.slice(1).forEach((row, index) => {
    const fail = (message: string) => new Error(`CSV row ${index + 2}: ${message}`);
    let parsedRow: ReturnType<typeof csvRow>;
    try {
      parsedRow = csvRow(kind, row, columns, resolveRef);
    } catch (error) {
      throw fail(error instanceof Error ? error.message : "Invalid mapping.");
    }
    const { sourceIdentity, input } = parsedRow;
    const key = kind === "mannequin-login" ? sourceIdentity.toLowerCase() : sourceIdentity;
    if (seen.has(key)) throw fail("duplicate source identity.");
    seen.add(key);
    if (input) parsed.mappings.push(input);
    else parsed.undecided += 1;
  });
  if (parsed.mappings.length === 0)
    throw new Error(`The CSV has no decisions to save. Fill in ${targetHeader} for a row.`);
  return parsed;
}

export interface IdentityCsvRow {
  /** The exact key, or `ref:` and its opaque ref when the key is not shown. */
  sourceIdentity: string;
  /** Null for a pending GHES identity that has no decision yet. */
  targetLogin: string | null;
  decision: GhesDecision;
  /** Safe display for people reading the file; import ignores it. */
  source: string;
}

/** A spreadsheet treats these leading characters as a formula; the display column is only read by people. */
function inertDisplay(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/**
 * The Mappings CSV for one identity type, in the format import accepts: a GHES
 * user row carries its decision, and GHES rows carry the safe display. A
 * pending row has an empty target and decision. Keys and targets are written
 * exactly, so importing the file unchanged saves the same decisions again.
 */
export function writeIdentityCsv(
  kind: IdentitySourceKind,
  rows: IdentityCsvRow[],
  draft = false,
): string {
  const ghes = kind.startsWith("ghe-migrator:");
  const decided = !draft && canKeepSeparate(kind);
  const header = [
    "source_identity",
    csvTargetHeader(kind),
    ...(decided ? ["decision"] : []),
    ...(ghes ? ["source"] : []),
  ];
  const records = rows.map((row) => [
    row.sourceIdentity,
    row.targetLogin ?? "",
    ...(decided ? [row.targetLogin === null ? "" : CSV_DECISION_WORDS[row.decision]] : []),
    ...(ghes ? [inertDisplay(row.source)] : []),
  ]);
  return stringify([header, ...records]);
}
