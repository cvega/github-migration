import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";
import { projectGhesSourceIdentity } from "../identity-input";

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

function parseRows(csv: string): MappingRow[] {
  if (!csv.trim()) return [];
  const rows: unknown = parse(csv, {
    columns: (columns: string[]) => {
      if (!["model_name", "source_url", "target_url"].every((column) => columns.includes(column))) {
        throw new Error(MISSING_COLUMNS);
      }
      return columns;
    },
    bom: true,
    skip_empty_lines: true,
    relax_column_count: false,
    trim: true,
  });
  if (!Array.isArray(rows) || !rows.every(isMappingRow)) throw new Error(MISSING_COLUMNS);
  return rows;
}

function targetUrl(webUrl: string, ...segments: string[]): string {
  return `${webUrl.replace(/\/+$/, "")}/${segments.map(encodeURIComponent).join("/")}`;
}

/**
 * The safe identity of a reported record: what a mapping is saved, listed and
 * looked up against. The reported URL itself goes only back to ghe-migrator.
 */
function identityKey(row: MappingRow, model: "user" | "team"): string | null {
  return projectGhesSourceIdentity(model, row.source_url);
}

function approvedTarget(
  row: MappingRow,
  model: "user" | "team",
  approved: ReadonlyMap<string, string>,
): string | undefined {
  const key = identityKey(row, model);
  return key === null ? undefined : approved.get(key);
}

/** Safe source identities of one record type that GHES or the archive reports. */
export function getGhesIdentityConflicts(csv: string, kind: "user" | "team"): string[] {
  return parseRows(csv).flatMap((row) => {
    const key = row.model_name === kind ? identityKey(row, kind) : null;
    return key === null ? [] : [key];
  });
}

/** A user or team that already exists on GHES and has no approved decision. */
export interface GhesPendingDecision {
  kind: "user" | "team";
  /** The safe identity a mapping is saved against, or null when the reported URL has none. */
  sourceIdentity: string | null;
  /** The login or team slug that already exists on GHES. */
  name: string;
}

const MAX_NAME_LENGTH = 100;

function lastPathSegment(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const segment = url.searchParams.get("name") ?? url.pathname.split("/").filter(Boolean).at(-1);
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The existing GHES name a conflict collides with: the login or team slug in
 * the target URL when GHES reports one, else the source's own name. Names are
 * shown to operators, so control characters are removed and length is bounded.
 */
function conflictName(row: MappingRow): string {
  // An unparsable value keeps only its last segment, so userinfo-like text is never shown.
  const name =
    lastPathSegment(row.target_url) ??
    lastPathSegment(row.source_url) ??
    row.source_url.split(/[/@]/).at(-1) ??
    "";
  return Array.from(name.replace(/\p{Cc}/gu, ""))
    .slice(0, MAX_NAME_LENGTH)
    .join("");
}

/** Every conflicting user or team in the CSVs without an approved mapping, in report order. */
export function getGhesPendingDecisions(
  conflictsCsv: string,
  recordsCsv: string,
  userMappings: ReadonlyMap<string, string>,
  teamMappings: ReadonlyMap<string, string>,
): GhesPendingDecision[] {
  const pending = new Map<string, GhesPendingDecision>();
  for (const row of [...parseRows(conflictsCsv), ...parseRows(recordsCsv)]) {
    const kind = row.model_name;
    if (kind !== "user" && kind !== "team") continue;
    if (approvedTarget(row, kind, kind === "user" ? userMappings : teamMappings)) continue;
    const sourceIdentity = identityKey(row, kind);
    pending.set(`${kind}\0${sourceIdentity ?? row.source_url}`, {
      kind,
      sourceIdentity,
      name: conflictName(row),
    });
  }
  return [...pending.values()];
}

export function approvedBitbucketRecords(
  csv: string,
  users: ReadonlyMap<string, string>,
  teams: ReadonlyMap<string, string>,
): string {
  const records = parseRows(csv).filter(
    (row) =>
      row.model_name === "organization" ||
      row.model_name === "repository" ||
      (row.model_name === "user" && approvedTarget(row, "user", users) !== undefined) ||
      (row.model_name === "team" && approvedTarget(row, "team", teams) !== undefined),
  );
  if (!records.some((row) => row.model_name === "repository"))
    throw new Error("GHES mapping audit returned no repository for the prepared Bitbucket archive");
  return stringify(records, { header: true, columns: Object.keys(records[0]!) });
}

export function buildGhesMigrationMap(
  conflictsCsv: string,
  recordsCsv: string,
  webUrl: string,
  targetOrg: string,
  targetRepo: string,
  userMappings: ReadonlyMap<string, string> = new Map(),
  teamMappings: ReadonlyMap<string, string> = new Map(),
): string {
  const deduplicated = new Map<string, MappingRow>();
  for (const original of [...parseRows(conflictsCsv), ...parseRows(recordsCsv)]) {
    const row = { ...original };
    const actionColumn = "recommended_action" in row ? "recommended_action" : "state";
    if (!(actionColumn in row)) throw new Error("ghe-migrator CSV is missing an action column");
    const targetLogin =
      row.model_name === "user" ? approvedTarget(row, "user", userMappings) : undefined;
    if (targetLogin) {
      row.target_url = targetUrl(webUrl, targetLogin);
      row[actionColumn] = "map";
    } else if (row.model_name === "team") {
      const slug = approvedTarget(row, "team", teamMappings);
      // Reported URLs can carry credentials, so these invariant messages never include them.
      if (!slug) {
        throw new Error(
          "GHES team conflict has no approved team mapping: add an approved team mapping in Mappings before restarting.",
        );
      }
      row.target_url = targetUrl(webUrl, "orgs", targetOrg, "teams", slug);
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
  return parseRows(csv).length;
}
