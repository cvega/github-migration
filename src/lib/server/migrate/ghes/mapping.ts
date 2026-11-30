import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { type GhesDecision, isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import {
  ghesSourceKey,
  ghesSourceName,
  rawUrlTarget,
  sourceIdentityText,
} from "../source-identity";

/** An approved decision for one exact source key: the GHES login or team slug and what to do with it. */
export interface ApprovedIdentity {
  target: string;
  decision: GhesDecision;
}

export type ApprovedIdentities = ReadonlyMap<string, ApprovedIdentity>;

const MISSING_COLUMNS = "ghe-migrator CSV is missing required mapping columns";

type MappingRow = Record<string, string> & {
  model_name: string;
  source_url: string;
  target_url: string;
};

// The header check guarantees the required columns; values must also be present.
const mappingRow = z
  .object({ model_name: z.string().min(1), source_url: z.string().min(1), target_url: z.string() })
  .catchall(z.string());

/** Check a parsed record in place: its own column order is what the audit CSV is written back in. */
function isMappingRow(row: unknown): row is MappingRow {
  return mappingRow.safeParse(row).success;
}

/** Which ghe-migrator output a row came from, named in a malformed-row stop. */
export type GhesCsvSource = "conflicts" | "mapping records" | "output";

interface RowCheck {
  source: GhesCsvSource;
  /** The importer's user identity kind, so a user or team row is named by its safe display. */
  sourceKind?: string;
}

/** The fields whose exact text is compared, matched or sent back to ghe-migrator. */
const EXACT_COLUMNS = ["model_name", "source_url", "target_url", "recommended_action", "state"];
const KNOWN_MODELS = new Set(["organization", "repository", "user", "team"]);

function isExactText(value: string): boolean {
  return value === value.trim() && !/\p{Cc}/u.test(value);
}

/** The record type and, for a user or team, the safe display of its source URL. */
function rowName(row: MappingRow, sourceKind: string | undefined): string {
  const model = KNOWN_MODELS.has(row.model_name) ? row.model_name : "unknown record type";
  if (!sourceKind || (model !== "user" && model !== "team")) return model;
  const kind = `${sourceKind}${model === "team" ? ":team" : ""}`;
  return `${model} ${sourceIdentityText(kind, row.source_url)}`;
}

/**
 * A ghe-migrator row that could be used only by rewriting it. Fields are never
 * trimmed, because the source URL is the exact key a mapping is saved and
 * matched against. The message names the output, record number, type and column,
 * and the identity only by its safe display, never by the reported value.
 */
export class MalformedGhesRow extends Error {
  /** `conflicts record 2 for user jsmith: source_url has …`, safe to show. */
  readonly row: string;
  /**
   * `record` is the 1-based data record after the header, which embedded line
   * breaks cannot shift. Without a record, the whole output is unusable and
   * only the output is named.
   */
  constructor(check: RowCheck, record?: { index: number; row: MappingRow; column: string }) {
    const output = check.source === "output" ? "output" : `${check.source} output`;
    let named = `${output}: its text has malformed Unicode`;
    if (record) {
      const defect = /\p{Cc}/u.test(record.row[record.column] ?? "")
        ? "control characters"
        : "whitespace at the start or end";
      named = `${check.source} record ${record.index} for ${rowName(record.row, check.sourceKind)}: ${record.column} has ${defect}`;
    }
    super(`Malformed ghe-migrator ${named}.`);
    this.row = named;
  }
}

function parseRecords(csv: string): unknown[] {
  const records: unknown = parse(csv, {
    columns: (columns: string[]) => {
      if (!["model_name", "source_url", "target_url"].every((column) => columns.includes(column))) {
        throw new Error(MISSING_COLUMNS);
      }
      return columns;
    },
    bom: true,
    skip_empty_lines: true,
    relax_column_count: false,
  });
  if (!Array.isArray(records)) throw new Error(MISSING_COLUMNS);
  return records;
}

const EXACT_ROWS: RowCheck = { source: "output" };

/**
 * Parse ghe-migrator CSV without changing any field. Unless `check` is null, a
 * row with whitespace at the edges or control characters in a compared column
 * is refused rather than trimmed or skipped. Only the post-import failure
 * count, which compares nothing, reads rows without that check.
 */
function parseRows(csv: string, check: RowCheck | null = EXACT_ROWS): MappingRow[] {
  if (!csv.trim()) return [];
  // csv-parse silently rewrites an unpaired surrogate as U+FFFD, so the text is
  // checked before any field exists. Strictly decoded output never has one.
  if (check && !csv.isWellFormed()) throw new MalformedGhesRow(check);
  return parseRecords(csv).map((record, index) => {
    if (!isMappingRow(record)) throw new Error(MISSING_COLUMNS);
    const column = check && EXACT_COLUMNS.find((name) => !isExactText(record[name] ?? ""));
    if (check && column)
      throw new MalformedGhesRow(check, { index: index + 1, row: record, column });
    return record;
  });
}

/**
 * Refuse ghe-migrator output that has a row which would have to be rewritten
 * to be used, naming that row by its line, type and safe display only.
 */
export function checkGhesRows(csv: string, source: GhesCsvSource, sourceKind: string): void {
  parseRows(csv, { source, sourceKind });
}

function targetUrl(webUrl: string, ...segments: string[]): string {
  return `${webUrl.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

/**
 * The key of a reported record: its exact source URL, which a mapping is saved
 * and looked up against, or null when that URL is rejected and cannot be stored.
 */
function identityKey(row: MappingRow): string | null {
  return ghesSourceKey(row.source_url);
}

function approvedTarget(
  row: MappingRow,
  approved: ApprovedIdentities,
): ApprovedIdentity | undefined {
  const key = identityKey(row);
  return key === null ? undefined : approved.get(key);
}

/** Storable keys of one record type that GHES or the archive reports. */
export function getGhesIdentityConflicts(csv: string, kind: "user" | "team"): string[] {
  return parseRows(csv).flatMap((row) => {
    const key = row.model_name === kind ? identityKey(row) : null;
    return key === null ? [] : [key];
  });
}

/** Safe text for each reported URL of this record type that is rejected as a key. */
export function getGhesRejectedIdentities(
  csv: string,
  kind: "user" | "team",
  sourceKind: string,
): string[] {
  return parseRows(csv).flatMap((row) =>
    row.model_name === kind && identityKey(row) === null
      ? [sourceIdentityText(sourceKind, row.source_url)]
      : [],
  );
}

/** A user or team that already exists on GHES and has no approved decision. */
export interface GhesPendingDecision {
  kind: "user" | "team";
  /** The exact key a mapping is saved against, or null when the reported URL is rejected. */
  sourceIdentity: string | null;
  /** The login or team slug that already exists on GHES. */
  name: string;
  /** A user whose login GitHub reserves, so GHES cannot import it under that login. */
  reserved?: true;
}

const GHES_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GHES_TEAM_SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/**
 * The login or team slug in a GHES target URL, when its raw text is exactly
 * `{origin}/{login}` or `{origin}/orgs/{org}/teams/{slug}` with names GitHub
 * could give. Like a source URL, it is read without parsing the path, so no
 * other segment, parameter, query or fragment text is ever shown.
 */
function ghesTargetName(targetUrl: string, kind: "user" | "team"): string | null {
  const segments = ghesTargetSegments(targetUrl);
  if (!segments) return null;
  const [first = "", org = "", teams, slug = "", ...rest] = segments;
  if (kind === "user") return segments.length === 1 && GHES_LOGIN.test(first) ? first : null;
  const team = first === "orgs" && teams === "teams" && rest.length === 0;
  return team && GHES_LOGIN.test(org) && GHES_TEAM_SLUG.test(slug) ? slug : null;
}

/** The raw path segments of a GHES target URL without credentials, query or fragment. */
function ghesTargetSegments(targetUrl: string): string[] | null {
  if (!URL.canParse(targetUrl)) return null;
  const url = new URL(targetUrl);
  if (url.username || url.password) return null;
  const target = rawUrlTarget(targetUrl);
  return target && target.query === null && target.fragment === null ? target.segments : null;
}

/**
 * The name a conflict is reported by: the existing GHES login or team slug
 * when the target URL names one, else the safe display of the source URL.
 * Names reach events and failure reasons, so the source key never does.
 */
function conflictName(row: MappingRow, kind: "user" | "team", sourceKind: string): string {
  return (
    ghesTargetName(row.target_url, kind) ??
    sourceIdentityText(`${sourceKind}${kind === "team" ? ":team" : ""}`, row.source_url)
  );
}

/**
 * Whether a reported user has a login GitHub reserves, judged from its
 * recognized source login or the GHES login it was reported against.
 */
function hasReservedLogin(row: MappingRow, sourceKind: string): boolean {
  const login = ghesSourceName(sourceKind, row.source_url);
  const target = ghesTargetName(row.target_url, "user");
  return [login, target].some((name) => name !== null && isReservedGhesLogin(name));
}

/** Every conflicting user or team in the CSVs without an approved mapping, in report order. */
export function getGhesPendingDecisions(
  conflictsCsv: string,
  recordsCsv: string,
  userMappings: ApprovedIdentities,
  teamMappings: ApprovedIdentities,
  sourceKind: string,
): GhesPendingDecision[] {
  const pending = new Map<string, GhesPendingDecision>();
  for (const row of [...parseRows(conflictsCsv), ...parseRows(recordsCsv)]) {
    const kind = row.model_name;
    if (kind !== "user" && kind !== "team") continue;
    if (approvedTarget(row, kind === "user" ? userMappings : teamMappings)) continue;
    const reserved = kind === "user" && hasReservedLogin(row, sourceKind);
    pending.set(`${kind}\0${row.source_url}`, {
      kind,
      sourceIdentity: identityKey(row),
      name: conflictName(row, kind, sourceKind),
      ...(reserved ? { reserved } : {}),
    });
  }
  return [...pending.values()];
}

export function approvedBitbucketRecords(
  csv: string,
  users: ApprovedIdentities,
  teams: ApprovedIdentities,
): string {
  const records = parseRows(csv).filter(
    (row) =>
      row.model_name === "organization" ||
      row.model_name === "repository" ||
      (row.model_name === "user" && approvedTarget(row, users) !== undefined) ||
      (row.model_name === "team" && approvedTarget(row, teams) !== undefined),
  );
  if (!records.some((row) => row.model_name === "repository"))
    throw new Error("GHES mapping audit returned no repository for the prepared Bitbucket archive");
  return stringify(records, { header: true, columns: Object.keys(records[0]!) });
}

/**
 * The existing team slug an approved decision merges a reported team into.
 * ghe-migrator's documented team actions are import and merge, never rename, so
 * a team is only ever merged; storage refuses a separate team and this never
 * sends one. Reported URLs can carry credentials, so these messages never include them.
 */
function mergedTeam(row: MappingRow, teams: ApprovedIdentities): string {
  const team = approvedTarget(row, teams);
  if (!team)
    throw new Error(
      "GHES team conflict has no approved team mapping: add an approved team mapping in Mappings before restarting.",
    );
  if (team.decision !== "map")
    throw new Error(
      "GHES team decision cannot be applied: a team can only be merged into an existing team. Edit it in Mappings before restarting.",
    );
  return team.target;
}

export function buildGhesMigrationMap(
  conflictsCsv: string,
  recordsCsv: string,
  webUrl: string,
  targetOrg: string,
  targetRepo: string,
  userMappings: ApprovedIdentities = new Map(),
  teamMappings: ApprovedIdentities = new Map(),
): string {
  const deduplicated = new Map<string, MappingRow>();
  for (const original of [...parseRows(conflictsCsv), ...parseRows(recordsCsv)]) {
    const row = { ...original };
    const actionColumn = "recommended_action" in row ? "recommended_action" : "state";
    if (!(actionColumn in row)) throw new Error("ghe-migrator CSV is missing an action column");
    const user = row.model_name === "user" ? approvedTarget(row, userMappings) : undefined;
    if (user) {
      // Keeping a person separate is ghe-migrator's rename: a new suspended user under the chosen login.
      row.target_url = targetUrl(webUrl, user.target);
      row[actionColumn] = user.decision === "separate" ? "rename" : "map";
    } else if (row.model_name === "team") {
      row.target_url = targetUrl(webUrl, "orgs", targetOrg, "teams", mergedTeam(row, teamMappings));
      row[actionColumn] = "merge";
    } else if (row.model_name === "user") {
      throw new Error(
        "GHES user conflict requires a target URL; add an approved user mapping in Mappings before restarting.",
      );
    } else if (row.model_name === "organization") {
      row.target_url = targetUrl(webUrl, targetOrg);
      row[actionColumn] = "map";
    } else if (row.model_name === "repository") {
      row.target_url = targetUrl(webUrl, targetOrg, targetRepo);
      row[actionColumn] = "rename";
    }
    if (!row.target_url) {
      throw new Error(
        `GHES ${row.model_name} conflict requires a target URL; resolve the mapping before importing`,
      );
    }
    const action = row[actionColumn];
    if (!action) throw new Error("ghe-migrator CSV contains an empty action");
    row.recommended_action = action;
    delete row.state;
    deduplicated.set(`${row.model_name}\0${row.source_url}`, row);
  }
  if (deduplicated.size === 0) return "";
  return stringify([...deduplicated.values()], {
    header: true,
    columns: ["model_name", "source_url", "target_url", "recommended_action"],
  });
}

export function countGhesAuditFailures(csv: string): number {
  return parseRows(csv, null).length;
}
