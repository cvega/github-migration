import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { type GhesDecision, isReservedGhesLogin } from "$lib/migrate/ghes-decisions";
import { reportedKey, sourceIdentityText } from "../source-identity";
/** An approved decision for one exact source key: the GHES login or team slug and what to do with it. */
export interface ApprovedIdentity {
  target: string;
  decision: GhesDecision;
  requireSuspended?: boolean;
}

export type ApprovedIdentities = Pick<ReadonlyMap<string, ApprovedIdentity>, "get">;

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
  return `${model} unrecognized identity`;
}

/**
 * A ghe-migrator row that could be used only by rewriting it. Fields are never
 * trimmed, because the map must return the original exporter URL. The message names the output, record number, type and column,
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

export function targetUrl(webUrl: string, ...segments: string[]): string {
  return `${webUrl.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

function approvedTarget(row: MappingRow, approved: ApprovedIdentities) {
  return approved.get(row.source_url);
}

/** Original exporter URLs for one record type. Callers resolve them within the admitted source. */
export function getGhesIdentityConflicts(csv: string, kind: "user" | "team"): string[] {
  return parseRows(csv).flatMap((row) => {
    return row.model_name === kind ? [row.source_url] : [];
  });
}

export function gitlabArchiveBase(
  records: string,
  sourceOrg: string,
  sourceRepo: string,
): string | undefined {
  const project = sourceRepo.startsWith(`${sourceOrg}/`)
    ? sourceRepo
    : `${sourceOrg}/${sourceRepo}`;
  const suffix = `/${project}`;
  const row = parseRows(records).find(
    (r) => r.model_name === "repository" && r.source_url.endsWith(suffix),
  );
  if (!row || !plainWebPath(row.source_url)) return;
  return row.source_url.slice(0, -suffix.length);
}

/** An archived or conflicting identity that needs an operator decision. */
export interface GhesPendingDecision {
  kind: "user" | "team";
  /** The exact key a mapping is saved against, or null when the reported URL is rejected. */
  sourceIdentity: string | null;
  /** Safe login or team name to show the operator. */
  name: string;
  /** A user whose login GitHub reserves, so GHES cannot import it under that login. */
  reserved?: true;
  archiveRecord?: "conflicting" | "uncontested";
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
  const segments = plainWebPath(targetUrl)?.split("/");
  if (!segments) return null;
  const [first = "", org = "", teams, slug = "", ...rest] = segments;
  if (kind === "user") return segments.length === 1 && GHES_LOGIN.test(first) ? first : null;
  const team = first === "orgs" && teams === "teams" && rest.length === 0;
  return team && GHES_LOGIN.test(org) && GHES_TEAM_SLUG.test(slug) ? slug : null;
}

// Read the reported path without URL normalization, which could drop a segment
// and expose unrelated text as a target login in an operator-visible failure.
function plainWebPath(raw: string): string | undefined {
  if (!URL.canParse(raw)) return;
  return /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?::\d+)?\/([^?#\\]*)$/i.exec(raw)?.[1];
}

/** Every conflicting user or team in the CSVs without an approved mapping, in report order. */
export function getGhesPendingDecisions(
  conflictsCsv: string,
  recordsCsv: string,
  userMappings: ApprovedIdentities,
  teamMappings: ApprovedIdentities,
  sourceKind: string,
  api: string,
  publicBase?: string,
): GhesPendingDecision[] {
  const pending = new Map<string, GhesPendingDecision>();
  const conflicts = new Set(parseRows(conflictsCsv));
  for (const row of [...conflicts, ...parseRows(recordsCsv)]) {
    const kind = row.model_name;
    if (kind !== "user" && kind !== "team") continue;
    if (approvedTarget(row, kind === "user" ? userMappings : teamMappings)) continue;
    const key = reportedKey(
      sourceKind + (kind === "team" ? ":team" : ""),
      api,
      row.source_url,
      publicBase,
    );
    const sourceName = sourceIdentityText(sourceKind, key ?? "");
    const targetName = ghesTargetName(row.target_url, kind);
    const reserved =
      kind === "user" &&
      [sourceName, targetName].some((name) => name !== null && isReservedGhesLogin(name));
    const id = `${kind}\0${key ?? row.source_url}`;
    const existing = pending.get(id);
    if (existing) {
      if (!conflicts.has(row) && !existing.archiveRecord) existing.archiveRecord = "conflicting";
      continue;
    }
    pending.set(id, {
      ...(conflicts.has(row) ? {} : { archiveRecord: "uncontested" }),
      kind,
      sourceIdentity: key,
      name: targetName ?? sourceName,
      ...(reserved ? { reserved } : {}),
    });
  }
  return [...pending.values()];
}

export function archiveMappingRecords(
  csv: string,
  cloudTeamApprovals?: ApprovedIdentities,
): string {
  const records = parseRows(csv).filter(
    (row) =>
      row.model_name === "organization" ||
      row.model_name === "repository" ||
      row.model_name === "user" ||
      (row.model_name === "team" &&
        (!cloudTeamApprovals || approvedTarget(row, cloudTeamApprovals) !== undefined)),
  );
  if (!records.some((row) => row.model_name === "repository"))
    throw new Error("GHES mapping audit returned no repository for the prepared archive");
  return stringify(records, { header: true, columns: Object.keys(records[0]!) });
}

function approvedTeam(row: MappingRow, teams: ApprovedIdentities) {
  const team = approvedTarget(row, teams);
  if (!team)
    throw new Error(
      "GHES team conflict has no approved team mapping: add an approved team mapping in Mappings before restarting.",
    );
  if (team.decision !== "map" && team.decision !== "create")
    throw new Error(
      "GHES team decision cannot be applied: choose merge or create. Edit it in Mappings before restarting.",
    );
  return team;
}

/** The archive owner and its repository are mandatory in the first mapping pass. */
export function archiveDestinationRows(
  ownership: { organization: string; repository: string },
  webUrl: string,
  org: string,
  repo: string,
) {
  return [
    {
      model_name: "organization",
      source_url: ownership.organization,
      target_url: targetUrl(webUrl, org),
      recommended_action: "map",
    },
    {
      model_name: "repository",
      source_url: ownership.repository,
      target_url: targetUrl(webUrl, org, repo),
      recommended_action: "rename",
    },
  ];
}

/** The GUID audit identifies the actual destination even when the admitted REST path is occupied. */
export function auditedRepository(csv: string, webUrl: string) {
  const rows = auditedRepositories(csv, webUrl);
  return rows.length === 1 ? rows[0] : null;
}

export function auditedRepositories(csv: string, webUrl: string) {
  const base = `${webUrl.replace(/\/+$/, "")}/`;
  return parseRows(csv).map((row) => {
    if (
      row.model_name !== "repository" ||
      !["renamed", "imported"].includes(row.state ?? "") ||
      !row.target_url.startsWith(base)
    )
      return null;
    const path = row.target_url.slice(base.length).split("/");
    return path.length === 2 ? { owner: path[0], name: path[1], source: row.source_url } : null;
  });
}

/** Verify each submitted team URL against this GUID's completed audit. */
export function confirmedTeams(
  csv: string,
  expected: ReadonlyMap<string, ApprovedIdentity>,
  webUrl: string,
  org: string,
  conflictBased: boolean,
) {
  const seen = new Set<string>();
  for (const row of parseRows(csv)) {
    if (row.model_name !== "team") continue;
    const binding = expected.get(row.source_url);
    if (!binding && conflictBased) continue;
    if (!binding || seen.has(row.source_url)) return false;
    if (row.target_url !== targetUrl(webUrl, "orgs", org, "teams", binding.target)) return false;
    if (row.state !== (binding.decision === "create" ? "imported" : "merged")) return false;
    seen.add(row.source_url);
  }
  return seen.size === expected.size;
}

function preparedRows(
  conflicts: string,
  records: string,
  bindings?: { rows: MappingRow[]; firstPass: boolean },
) {
  const rows = [...parseRows(conflicts), ...parseRows(records)];
  if (!bindings) return rows;
  for (const row of rows) {
    if (row.model_name !== "organization" && row.model_name !== "repository") continue;
    const binding = bindings.rows.find(
      (bound) => bound.model_name === row.model_name && bound.source_url === row.source_url,
    );
    if (!binding) throw new Error("Prepared GHES records disagree with the archive ownership");
    row.target_url = binding.target_url;
  }
  return bindings.firstPass ? [...rows, ...bindings.rows] : rows;
}

export function buildGhesMigrationMap(
  conflictsCsv: string,
  recordsCsv: string,
  webUrl: string,
  targetOrg: string,
  targetRepo: string,
  userMappings: ApprovedIdentities = new Map(),
  teamMappings: ApprovedIdentities = new Map(),
  bindings?: { rows: MappingRow[]; firstPass: boolean },
): string {
  const deduplicated = new Map<string, MappingRow>();
  for (const original of preparedRows(conflictsCsv, recordsCsv, bindings)) {
    const row = { ...original };
    const actionColumn = "recommended_action" in row ? "recommended_action" : "state";
    if (!(actionColumn in row)) throw new Error("ghe-migrator CSV is missing an action column");
    const user = row.model_name === "user" ? approvedTarget(row, userMappings) : undefined;
    if (user) {
      row.target_url = targetUrl(webUrl, user.target);
      row[actionColumn] = "map";
    } else if (row.model_name === "team") {
      const team = approvedTeam(row, teamMappings);
      if (team.decision === "create") continue;
      row.target_url = targetUrl(webUrl, "orgs", targetOrg, "teams", team.target);
      row[actionColumn] = "merge";
    } else if (row.model_name === "user") {
      throw new Error(
        "GHES user conflict requires a target URL; add an approved user mapping in Mappings before restarting.",
      );
    } else if (row.model_name === "organization") {
      row.target_url = targetUrl(webUrl, targetOrg);
      row[actionColumn] = "map";
    } else if (row.model_name === "repository") {
      if (!bindings) row.target_url = targetUrl(webUrl, targetOrg, targetRepo);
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

type NameRecord = (row: MappingRow) => string;

export function rejectedMappingRows(
  numbers: number[],
  mapping: string,
  name: NameRecord,
): string[] {
  const submitted = parseRows(mapping);
  return numbers.map((number) => {
    const row = submitted[number - 2]; // GHES counts the CSV header as row one.
    return row ? name(row) : "unidentified mapping row";
  });
}

/** The GUID audit before import reports the pending action, including map for existing users. */
export function unconfirmedMappings(
  csv: string,
  applied: ReadonlySet<string>,
  archived: Record<"user" | "team", Set<unknown>>,
  name: NameRecord,
  creates: Iterable<MappingRow> = [],
): string[] {
  const expected = new Map<string, MappingRow>();
  const key = (row: MappingRow) => row.model_name + "\0" + row.source_url;
  const identity = (row: MappingRow) => row.model_name === "user" || row.model_name === "team";
  for (const mapping of applied)
    for (const row of parseRows(mapping).filter(identity)) expected.set(key(row), row);
  const owners = new Set<string>();
  for (const row of creates) {
    expected.set(key(row), row);
    if (row.model_name === "organization") owners.add(row.source_url);
  }
  const failures = new Set<string>();
  for (const kind of ["user", "team"] as const) {
    for (const url of archived[kind]) {
      const row = {
        model_name: kind,
        source_url: typeof url === "string" ? url : "",
        target_url: "",
      };
      if (!expected.has(key(row))) failures.add(name(row));
    }
  }
  const rows = parseRows(csv);
  if (!rows.some((row) => row.model_name === "repository"))
    failures.add("repository audit missing");
  for (const row of rows.filter(
    (row) => identity(row) || (row.model_name === "organization" && owners.has(row.source_url)),
  )) {
    const binding = expected.get(key(row));
    if (
      !binding ||
      row.target_url !== binding.target_url ||
      row.state !== binding.recommended_action
    )
      failures.add(name(row));
    expected.delete(key(row));
  }
  for (const row of expected.values()) failures.add(name(row));
  return [...failures];
}

export function countGhesAuditFailures(csv: string): number {
  return parseRows(csv, null).length;
}
