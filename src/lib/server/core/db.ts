import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

let db: Database | undefined;

export const BUSY_TIMEOUT_MS = 5000;
const WAL_RETRY_DELAY_MS = 10;

export interface DomainStore {
  domain: string;
  version: number;
  tables: readonly DurableTableContract[];
  applySchema(db: Database): void;
  onInit?(db: Database): void;
}

export interface DurableTableContract {
  name: string;
  purpose: string;
  notes: string;
}

export const VERSION_TABLE = {
  name: "app_schema_versions",
  purpose: "Per-domain schema versions",
  notes: "Startup requires exactly the current auth, migrate, and profile baselines",
} as const;

/** A stored row that does not have the shape its reader requires. */
export class InvalidRowError extends Error {
  override readonly name = "InvalidRowError";
}

/** Any number SQLite returns. A REAL column can hold ±Infinity, which `z.number()` rejects. */
export const storedNumber = z.custom<number>((value) => typeof value === "number");

/** A nullable text column, read as null when it holds anything but text. */
export const lenientText = z.string().nullable().catch(null);

/** A nullable numeric column, read as null when it holds anything but a number. */
export const lenientNumber = storedNumber.nullable().catch(null);

/** Any single column value bun:sqlite returns, usable again as a binding. */
export const storedValue = z.union([
  z.string(),
  z.number(),
  z.bigint(),
  z.instanceof(Uint8Array),
  z.null(),
]);

/**
 * Validate one row against its schema. The error names only the schema's
 * description: a ZodError omits input values, so stored secrets such as token
 * digests never reach the message or its cause.
 */
export function parseRow<T>(schema: z.ZodType<T>, row: unknown): T {
  const parsed = schema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new InvalidRowError(`Invalid stored ${schema.description ?? "database"} row`, {
    cause: parsed.error,
  });
}

const rowIdSchema = z.object({ id: z.unknown() });

/** A row's `id` for an operator message, even when the rest of the row is unreadable. */
export function storedRowId(row: unknown): string {
  return String(rowIdSchema.safeParse(row).data?.id);
}

/**
 * Validate a row keyed by an `id` column and name its first failing column:
 * `Invalid <label> row <id>: <column message>`. The id is omitted when the id
 * itself is the failure. List `id` first in the schema and the remaining
 * columns in the order their failures should be reported.
 */
export function parseIdentifiedRow<T>(schema: z.ZodType<T>, row: unknown, label: string): T {
  const parsed = schema.safeParse(row);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const subject =
    issue?.path[0] === "id" ? `Invalid ${label} row` : `Invalid ${label} row ${storedRowId(row)}`;
  throw new InvalidRowError(`${subject}: ${issue?.message}`, { cause: parsed.error });
}

/** The first row of a statement, validated, or null when it returns none. */
export function queryOne<T, P extends SQLQueryBindings[]>(
  statement: Statement<unknown, P>,
  schema: z.ZodType<T>,
  ...params: P
): T | null {
  const row = statement.get(...params);
  return row === null || row === undefined ? null : parseRow(schema, row);
}

/** The single row an aggregate such as `COUNT(*)` always returns. */
export function queryAggregate<T, P extends SQLQueryBindings[]>(
  statement: Statement<unknown, P>,
  schema: z.ZodType<T>,
  ...params: P
): T {
  const row = queryOne(statement, schema, ...params);
  if (row === null) {
    throw new InvalidRowError(`Missing stored ${schema.description ?? "aggregate"} row`);
  }
  return row;
}

/** The `count` column of a `COUNT(*) AS count` query. */
export const countRow = z.object({ count: storedNumber }).describe("row count");

/** Every row of a statement, each validated before any is returned. */
export function queryAll<T, P extends SQLQueryBindings[]>(
  statement: Statement<unknown, P>,
  schema: z.ZodType<T>,
  ...params: P
): T[] {
  return statement.all(...params).map((row) => parseRow(schema, row));
}

/** Validate rows one at a time while the statement streams them. */
export function* queryEach<T, P extends SQLQueryBindings[]>(
  statement: Statement<unknown, P>,
  schema: z.ZodType<T>,
  ...params: P
): Generator<T> {
  for (const row of statement.iterate(...params)) yield parseRow(schema, row);
}

const tableNameRow = z.object({ name: z.string() }).describe("schema table");
const versionRow = z
  .object({ domain: z.string(), version: storedNumber })
  .describe("domain schema version");
const busyTimeoutRow = z.object({ timeout: storedNumber }).describe("busy timeout");

export function validateSchema(database: Database, domains: readonly DomainStore[]): void {
  const tables = new Set(
    queryAll(
      database.query("SELECT name FROM sqlite_schema WHERE type = 'table'"),
      tableNameRow,
    ).map((row) => row.name),
  );
  const incompatible = "Unsupported database schema. Start with a fresh data directory.";
  if (!tables.has(VERSION_TABLE.name)) throw new Error(incompatible);
  let rows: { domain: string; version: number }[];
  try {
    // An unreadable version row is as incompatible as a missing table.
    rows = queryAll(database.query("SELECT domain, version FROM app_schema_versions"), versionRow);
  } catch (cause) {
    throw new Error(incompatible, { cause });
  }
  if (
    rows.length !== domains.length ||
    !domains.every(
      (store) =>
        rows.some((row) => row.domain === store.domain && row.version === store.version) &&
        store.tables.every((table) => tables.has(table.name)),
    )
  )
    throw new Error(incompatible);
}

export function initializeSchema(database: Database, domains: readonly DomainStore[]): void {
  database
    .transaction(() => {
      if (
        !database.query("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()
      ) {
        database.run(
          "CREATE TABLE IF NOT EXISTS app_schema_versions (domain TEXT PRIMARY KEY NOT NULL, version INTEGER NOT NULL)",
        );
        const record = database.prepare(
          "INSERT INTO app_schema_versions (domain, version) VALUES (?, ?)",
        );
        for (const store of domains) {
          store.applySchema(database);
          record.run(store.domain, store.version);
        }
        return;
      }

      validateSchema(database, domains);
    })
    .immediate();
}

export interface WalRetryOptions {
  timeoutMs?: number;
  sleep?: (ms: number) => void;
  now?: () => number;
}

function isBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
}

/**
 * Switch to WAL, retrying while another connection holds a lock. SQLite returns
 * SQLITE_BUSY for this switch without consulting busy_timeout when a peer holds
 * a write lock, but waits out the full busy_timeout when it holds a read lock.
 * Each attempt and each sleep is therefore capped by the time left before the
 * deadline, and the connection's own busy_timeout is restored on every outcome.
 */
export function enableWal(
  database: Database,
  {
    timeoutMs = BUSY_TIMEOUT_MS,
    sleep = (ms) => Bun.sleepSync(ms),
    now = () => performance.now(),
  }: WalRetryOptions = {},
): void {
  const deadline = now() + timeoutMs;
  const original = queryOne(database.query("PRAGMA busy_timeout"), busyTimeoutRow)?.timeout;
  try {
    for (;;) {
      const remaining = Math.max(0, deadline - now());
      database.run(`PRAGMA busy_timeout = ${Math.ceil(remaining)}`);
      try {
        database.run("PRAGMA journal_mode = WAL");
        return;
      } catch (error) {
        const left = deadline - now();
        if (!isBusy(error) || left <= 0) throw error;
        sleep(Math.min(WAL_RETRY_DELAY_MS, left));
      }
    }
  } finally {
    if (original !== undefined) database.run(`PRAGMA busy_timeout = ${original}`);
  }
}

export function initStore(
  dbPath: string,
  domains: readonly DomainStore[],
  { runStartupHooks = true }: { runStartupHooks?: boolean } = {},
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const database = new Database(dbPath, { create: true });
  try {
    database.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    database.run("PRAGMA foreign_keys = ON");
    initializeSchema(database, domains);
    enableWal(database);
    if (runStartupHooks) {
      for (const domain of domains) domain.onInit?.(database);
    }
    db = database;
  } catch (error) {
    try {
      if (database.inTransaction) database.run("ROLLBACK");
    } finally {
      database.close();
    }
    throw error;
  }
}

export function getDb(): Database {
  if (!db) throw new Error("Store not initialized — call initStore() first");
  return db;
}

export function checkStoreReady(): void {
  const database = getDb();
  database.run("SELECT 1");
  database.run("BEGIN IMMEDIATE");
  try {
    database.run("CREATE TABLE __gh_migrate_readiness_probe (id INTEGER)");
  } finally {
    database.run("ROLLBACK");
  }
}

export function closeStore(): void {
  if (db) {
    db.close();
    db = undefined;
    console.log("[db] Database closed");
  }
}
