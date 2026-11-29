import { parse } from "csv-parse/sync";
import { stringify } from "csv-stringify/sync";
import { z } from "zod";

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

export function getGhesUserConflicts(conflictsCsv: string): string[] {
  return parseRows(conflictsCsv)
    .filter((row) => row.model_name === "user")
    .map((row) => row.source_url);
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
      (row.model_name === "user" && users.has(row.source_url)) ||
      (row.model_name === "team" && teams.has(row.source_url)),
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
    const targetLogin = row.model_name === "user" ? userMappings.get(row.source_url) : undefined;
    if (targetLogin) {
      row.target_url = targetUrl(webUrl, targetLogin);
      row[actionColumn] = "map";
    } else if (row.model_name === "team") {
      const slug = teamMappings.get(row.source_url);
      if (!slug) {
        throw new Error(
          `GHES team conflict for ${row.source_url}: add an approved team mapping in Mappings before restarting.`,
        );
      }
      row.target_url = targetUrl(webUrl, "orgs", targetOrg, "teams", slug);
      row[actionColumn] = "merge";
    } else if (row.model_name === "user") {
      throw new Error(
        `GHES user conflict requires a target URL for ${row.source_url}; add an approved user mapping in Mappings before restarting.`,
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
        `GHES ${row.model_name} conflict requires a target URL for ${row.source_url}; resolve the mapping before importing`,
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
