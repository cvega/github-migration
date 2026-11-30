/**
 * The users of a GHES instance, read from the site-admin `ghe-user-csv`
 * export. The preflight compares source logins and emails against it, so an
 * export it cannot read exactly is refused rather than guessed at: a wrong
 * column would make every login look free.
 */
import { parse } from "csv-parse/sync";

export interface GhesUser {
  login: string;
  /** The account's email, or null when the export has none for it. */
  email: string | null;
}

/** Thrown for an export that is empty or whose rows are not users. The message never quotes a row. */
export class GhesUserExportError extends Error {}

/** GHES logins are letters, digits and hyphens; a directory can make them longer than GitHub.com's 39. */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,254}$/;

/** Where the login and email are: named by a header row when there is one, else the first two columns. */
function columns(first: string[]): { login: number; email: number; header: boolean } {
  const names = first.map((cell) => cell.trim().toLowerCase());
  const login = names.indexOf("login");
  if (login < 0) return { login: 0, email: 1, header: false };
  const email = names.indexOf("email");
  if (email < 0) throw new GhesUserExportError("GHES user export has no email column");
  return { login, email, header: true };
}

function records(csv: string): string[][] {
  try {
    return parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: true });
  } catch {
    throw new GhesUserExportError("GHES user export is not valid CSV");
  }
}

export function parseGhesUserExport(csv: string): GhesUser[] {
  const rows = records(csv);
  const layout = columns(rows[0] ?? []);
  const users = (layout.header ? rows.slice(1) : rows).map((row, index) => {
    const login = row[layout.login] ?? "";
    if (!LOGIN.test(login))
      throw new GhesUserExportError(`GHES user export row ${index + 1} has no valid login`);
    const email = row[layout.email] ?? "";
    return { login, email: email.includes("@") ? email : null };
  });
  // Every instance has at least its site administrator, so no users means the export was not read.
  if (users.length === 0) throw new GhesUserExportError("GHES user export listed no users");
  return users;
}
