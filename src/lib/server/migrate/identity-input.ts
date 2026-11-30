import { parse } from "csv-parse/sync";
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

export function validateIdentityInput(
  kind: IdentitySourceKind,
  input: IdentityInput,
): IdentityInput {
  // Both values are stored and compared exactly as entered, so neither is trimmed.
  const { sourceIdentity, targetLogin } = input;
  requireWellFormed("source identity", sourceIdentity);
  requireWellFormed("target", targetLogin);
  if (
    !sourceIdentity ||
    sourceIdentity.length > MAX_SOURCE_IDENTITY_LENGTH ||
    /\p{Cc}/u.test(sourceIdentity)
  ) {
    throw new Error("Source identity is empty, too long, or contains control characters.");
  }
  if (isPadded(sourceIdentity)) throw new Error(`The source identity ${PADDED}.`);
  if (isPadded(targetLogin)) throw new Error(`The target ${PADDED}.`);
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

export function parseIdentityCsv(kind: IdentitySourceKind, csv: string): IdentityInput[] {
  const targetHeader = kind.endsWith(":team") ? "target_team_slug" : "target_username";
  // csv-parse silently rewrites an unpaired surrogate as U+FFFD, so the whole
  // text is checked first; an uploaded file is strictly decoded and never has one.
  if (!csv.isWellFormed())
    throw new Error("The CSV text is not well-formed Unicode. Nothing was saved.");
  let rows: string[][];
  try {
    // Fields are kept exactly; a padded value is refused by row, never trimmed.
    rows = parse(csv, {
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    });
  } catch {
    throw new Error(`The CSV is malformed. Use source_identity,${targetHeader} as the header.`);
  }
  if (
    rows.length < 2 ||
    rows[0]?.length !== 2 ||
    rows[0][0] !== "source_identity" ||
    rows[0][1] !== targetHeader
  ) {
    throw new Error(
      `The CSV must have source_identity,${targetHeader} headers and at least one mapping.`,
    );
  }
  if (rows.length > 501) throw new Error("The CSV cannot contain more than 500 mappings.");
  const seen = new Set<string>();
  return rows.slice(1).map((row, index) => {
    let input: IdentityInput;
    try {
      input = validateIdentityInput(kind, {
        sourceIdentity: row[0] ?? "",
        targetLogin: row[1] ?? "",
      });
    } catch (error) {
      throw new Error(
        `CSV row ${index + 2}: ${error instanceof Error ? error.message : "Invalid mapping."}`,
      );
    }
    const key =
      kind === "mannequin-login" ? input.sourceIdentity.toLowerCase() : input.sourceIdentity;
    if (seen.has(key)) throw new Error(`CSV row ${index + 2}: duplicate source identity.`);
    seen.add(key);
    return input;
  });
}
